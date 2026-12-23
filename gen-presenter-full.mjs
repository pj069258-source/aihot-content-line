#!/usr/bin/env node
// 第 4C 環（正式）：全長虛擬主播口播片
//
//   node gen-presenter-full.mjs --base 2026-10-07-yr8cuhe0f64pk2piv1h8c9pvo
//   node gen-presenter-full.mjs --audio <mp3> --seconds 30
//
// 產出：assets/presenter/chunks/<tag>-NN.mp4（逐段，可斷點續跑）
//       assets/presenter/full-<tag>.mp4（接好 + 配返我哋自己嘅音頻）
//
// ── 為何要分段
// H3 嘅 `length` 訓練範圍係 124–362 幀（5.2–15.1 秒），超出就會劣化。
// 一條 61 秒片 = 1466 幀，所以一定要切段生成再合併。
//
// ── 為何 H3 自己嘅音頻要丟棄
// 音頻錨定會令 H3 生成「時序跟足我哋段聲」嘅畫面，但佢輸出嘅音頻係經 VAE
// **重合成**過嘅（實測：包絡相關 0.97，但波形樣本級相關只有 0.02）。
// 所以最終一定要用返我哋原本嘅 edge-tts 音頻 —— 時序一致，所以口型一樣對得上。
//
// ── 為何要「連戲」
// 每段嘅 `first_frame` 用上一段嘅**最後一格**（第一段用肖像），
// 咁樣段與段之間嘅姿態、光線、取景就會接得住，唔會跳。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";
import { comfyStats, ensureHeadroom, download, filesOf, submit, uploadFile, waitFor } from "./lib/comfy.mjs";
import { validateChunk, frameStats } from "./lib/presenter-check.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const dir = path.join(import.meta.dirname, "assets", "presenter");
const chunkDir = path.join(dir, "chunks");
const base = arg("base", null);
const voiceDir = path.join(config.outDir, "voice");
const audioSrc = arg("audio", base ? path.join(voiceDir, `${base}.mp3`) : null);
const image = arg("image", path.join(dir, "presenter.png"));
const W = Number(arg("width", "832"));
const H = Number(arg("height", "1216"));
const SEED = Number(arg("seed", "20261011"));
/**
 * 每段目標長度（秒）。上限 15.08（362 幀），但**預設只用 6 秒**。
 *
 * ── 為何唔用到上限（實測決定）
 * 原本用 12.25 秒，結果某些段連續 5 次都失敗：生成片中途「切鏡」去另一個場景，
 * 而且突變點都落喺旁白提到品牌名嘅位置（Acer／ASUS／GB10／DGX OS）。
 * 一度以為係「品牌名觸發」，但 chunk 1 一樣充滿品牌名卻一次過關。
 *
 * 做咗一個針對性實驗：**用完全相同嘅品牌名音頻（15–21 秒），但只生成 6 秒** ——
 *   12.25 秒段：連續 5 次失敗（亮度跨度 11–113、相關性 0.02–0.43）
 *   6 秒段    ：**一次就過**（亮度跨度 2.6、相關性 0.9382）
 * 即係根因係**生成長度**，唔係內容 —— 模型喺較長嘅單鏡生成中有空間「分鏡」。
 *
 * 附帶好處：6 秒段每次只 4.3 分鐘（12.25 秒要 13 分鐘），
 * 11 段 × 4.3 分鐘 ≈ 47 分鐘，比 5 段 × 13 分鐘（未計重試）**更快**。
 */
const CHUNK_MAX = Number(arg("chunk-seconds", "6.0"));
const MIN_CHUNK = 5.2;
/**
 * 每段最多試幾次。
 *
 * 實測：真正「換場景」嘅失敗率大約一半，但**弱段**（相關性 0.4–0.6）更常見，
 * 而弱段一樣唔可以出街。所以要有足夠次數；每次約 13 分鐘，
 * 但失敗係隨機嘅，多試幾次通常會中。
 */
const MAX_ATTEMPTS = Number(arg("max-attempts", "5"));
/**
 * 肖像錨定點數（連音頻錨定另計）。**預設 2 ＝段頭同中段，一定唔會錨尾格**。
 * 錨得越多越穩但越慢，而且每個錨點都會令該格「凍結」成靜態肖像 ——
 * 所以唔可以為咗穩定而無限加。
 */
const ANCHORS = Number(arg("anchors", "2"));

if (!audioSrc || !existsSync(audioSrc)) {
  console.error("要指定 --base <檔名> 或者 --audio <mp3>");
  process.exit(1);
}
if (!existsSync(image)) {
  console.error(`搵唔到主播肖像：${image}`);
  process.exit(1);
}
const tag = base ?? path.basename(audioSrc).replace(/\.[^.]+$/, "");

/** 合法幀數：必須 ≡ 5 (mod 17)。 */
const pmod = (x, n) => ((x % n) + n) % n;
const framesFor = (s) => {
  const base = Math.max(5, Math.round(s * 24));
  return base + pmod(5 - pmod(base, 17), 17);
};

const ff = (args, opts = {}) => spawnSync(config.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
const probe = (file) => {
  const r = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
  return Number((r.stdout || "0").trim()) || 0;
};

const audioDur = probe(audioSrc);
if (audioDur <= 0) {
  console.error(`量唔到音頻長度：${audioSrc}`);
  process.exit(1);
}
const total = Math.min(Number(arg("seconds", String(audioDur))) || audioDur, audioDur);

/** 段數：每段唔超過 CHUNK_MAX，亦唔短過 MIN_CHUNK。 */
let n = Math.max(1, Math.ceil(total / CHUNK_MAX));
while (n > 1 && total / n < MIN_CHUNK) n -= 1;
const chunkDur = total / n;
const frames = framesFor(chunkDur);
const videoDur = frames / 24;

/**
 * 第 2 段起：多生成 `TRIM_TARGET` 秒，再剪走段頭被錨住嗰截。
 *
 * 為何需要：肖像係靜態閉嘴嘅，錨喺段頭（frame 0）會令開頭約 0.5–1 秒口部唔動。
 * 實測（逐格量口部動作）：段邊界每次都有 8–24 格（0.33–1.0 秒）凍結，
 * 用戶聽落就係「斷斷續續」。多生成再剪走，被釘住嗰截就唔會入到成品。
 *
 * 注意幀數要量化（≡5 mod 17），所以實際剪走量會多過 TRIM_TARGET，
 * 呢個冇問題 —— 剪走幾多都只係丟棄，唔影響對齊。
 */
const TRIM_TARGET = Number(arg("trim", "0.75"));
const genInnerFrames = framesFor(chunkDur + TRIM_TARGET);
const genInnerVideoDur = genInnerFrames / 24;
const genInnerDur = genInnerVideoDur;

mkdirSync(chunkDir, { recursive: true });

/**
 * 分鏡參數指紋。
 *
 * 為何一定要有：片段檔名係 `<tag>-NN.mp4`，**唔會反映切段參數**。
 * 如果改咗段長度（或者音頻、總長、剪走量），舊片段嘅內容邊界就已經唔對，
 * 但續跑驗證只會驗「畫質」而唔會知參數變咗 —— 結果就會攞住舊邊界嘅片段
 * 當成新嘅用，出嚟嘅片音畫唔同步。
 * 呢個同「見到檔案存在就跳過」係同一類 bug：**續跑要驗嘅唔止品質，仲有參數**。
 */
const paramsFile = path.join(chunkDir, `${tag}.params.json`);
const params = {
  total: Number(total.toFixed(4)),
  n,
  chunkDur: Number(chunkDur.toFixed(4)),
  frames,
  genInnerFrames,
  trimTarget: TRIM_TARGET,
  audio: path.basename(audioSrc),
  image: path.basename(image),
  size: `${W}x${H}`,
};
const paramsJson = JSON.stringify(params);
if (existsSync(paramsFile)) {
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(paramsFile, "utf8"));
  } catch {
    prev = null;
  }
  if (JSON.stringify(prev) !== paramsJson) {
    const stale = readdirSync(chunkDir).filter((f) => f.startsWith(tag));
    console.log(`⚠ 切段參數同上次唔同，作廢 ${stale.length} 個舊片段（內容邊界已經唔對）：`);
    for (const f of stale) rmSync(path.join(chunkDir, f), { force: true });
  }
}
writeFileSync(paramsFile, paramsJson, "utf8");

console.log(`全長主播生成：${tag}`);
console.log(`  肖像：${path.basename(image)}　音頻：${path.basename(audioSrc)}（${audioDur.toFixed(2)} 秒，用 ${total.toFixed(2)} 秒）`);
console.log(`  分 ${n} 段，每段 ${chunkDur.toFixed(2)} 秒 → ${frames} 幀（${videoDur.toFixed(2)} 秒）`);
console.log(
  `  第 2 段起多生成 ${TRIM_TARGET.toFixed(2)} 秒再剪走段頭（${genInnerFrames} 幀／${genInnerVideoDur.toFixed(2)} 秒，實際剪走 ${(genInnerVideoDur - chunkDur).toFixed(2)} 秒）`,
);
console.log(`  合計影片 ${(videoDur * n).toFixed(2)} 秒（最後會裁返 ${total.toFixed(2)} 秒）`);
console.log(`  輸出：${path.join(dir, `full-${tag}.mp4`)}\n`);

/**
 * 提示詞。
 *
 * 「唔可以分鏡」要寫得非常明確，而且要講「**冇**其他鏡頭」而唔係只講「no cuts」。
 * 實測：某一段旁白列舉咗一串公司名（Acer、ASUS、Dell、Gigabyte、HP、MSI），
 * 模型連續三次都嘗試「展示」呢串品牌而分鏡 —— 單靠 `no cuts` 擋唔住。
 */
const PROMPT =
  "A professional news presenter in a studio, speaking directly to the camera with clear natural speech. " +
  "Natural expressive lip movement matching the speech, occasional blinking, subtle natural head movement. " +
  "Keep the exact same face, hairstyle, clothing, background and lighting as the first frame. " +
  "The scene never changes. There are no cuts, no edits, no transitions. " +
  "There are no other shots, no close-ups, no cutaways, no inserts, no b-roll, no graphics, no pictures. " +
  "The camera is locked off and never moves or zooms. " +
  "Only the presenter's mouth, eyes and small head movements change from the first frame. " +
  "Nothing else in the frame changes at any time. " +
  "No text, no watermark, no logo, no other people";

const UNET = "minimax_h3_fl2va_pruned_int8_convrot.safetensors";
const CLIP = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors";
const VAE_V = "minimax_h3_video_vae_int8_convrot.safetensors";
const VAE_A = "minimax_h3_audio_vae_fp32.safetensors";
const LORA = "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors";

/**
 * 喺指定音頻窗口搵**最長嘅幾個自然停頓**，回傳相對窗口起點嘅秒數（由長到短）。
 *
 * ── 為何要搵停頓（實測推斷出嚟嘅關鍵）
 * 肖像係一張**閉嘴靜態相**。錨定佢會令該格停成嗰個樣 —— 即係「停嘴」。
 * 出片之後逐格量口部動作，見到凍結位置**正好就係錨點位置**：
 *   chunk 3（2 點錨定：0、中）→ 凍結喺 t=30.6s（＝段起點 +6.1s，即中錨點）
 *   chunk 4（4 點錨定）      → 凍結喺 t=42.9s、45.9s（＝第 2、3 個錨點）
 * 所以「有需要錨定」同「唔想停嘴」係直接衝突嘅。
 *
 * 出路：**把錨點放喺本來就應該停嘴嘅位置** —— 即係旁白本身嘅停頓。
 * 咁樣停嘴就變成自然，而錨定嘅穩定作用仍然保留。
 */
function findPauses(audioFile, from, dur) {
  const r = spawnSync(
    config.ffmpeg,
    ["-hide_banner", "-ss", String(from), "-t", String(dur), "-i", audioFile,
      "-af", "silencedetect=noise=-35dB:d=0.18", "-f", "null", "-"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  const out = `${r.stderr ?? ""}\n${r.stdout ?? ""}`;
  const starts = [...out.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...out.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
  const pauses = [];
  for (let i = 0; i < starts.length; i++) {
    const e = ends[i] ?? dur;
    const len = e - starts[i];
    if (len >= 0.2) pauses.push({ mid: Math.max(0, (starts[i] + e) / 2), len });
  }
  return pauses.sort((a, b) => b.len - a.len);
}

/**
 * 工作圖：**兩層錨定**。
 *
 * 第一層（音頻）：`MiniMaxH3AddGuide` 喺 frame 0 錨定我哋嘅 TTS，令口型跟音頻。
 *
 * 第二層（圖像）：**同一張肖像錨定喺多個格位**。
 *
 * ── 為何第二層係必需（實測踩到）
 * H3 係「影片生成」模型，會自己分鏡。實測一段 12.25 秒嘅生成片，
 * 其中 5.5 秒突然變成**完全唔同嘅場景**（同首格相關性 −0.03、亮度由 37 跳到 117），
 * 而且**換 seed 都會再現**（兩次都同一種失效）—— 唔係隨機，係模型把
 * 12 秒當成「兩個鏡頭」。
 *
 * 節點原始碼寫明可以「Chain several nodes to anchor several frames」，
 * 所以做法係喺段內多個格位錨定同一張肖像，強制佢全程都係同一個人同一個景。
 *
 * ── 但**唔可以錨喺尾格**（frame_idx: -1）—— 用戶睇片回報後實測確認
 * 肖像係**閉嘴靜態**嘅。錨喺尾格等於喺一段講嘢途中強制停嘴，出片之後
 * 逐格量口部動作就見到每個段邊界都有一次凍結：
 *
 *   t=11s  該秒平均動作 0.2　最長連續凍結 **24 格（1.0 秒）**  ← 段 1 尾
 *   t=24s  平均 1.2　凍結 11 格                              ← 段 2 尾
 *   t=36s  平均 0.7　凍結 12 格                              ← 段 3 尾
 *   t=48s  平均 0.1　凍結 **24 格（1.0 秒）**                ← 段 4 尾
 *
 * 用戶描述就係「數字人說話時斷斷續續」。所以：
 *   · **唔再錨尾格**（`anchors` 只覆蓋段頭同中段）
 *   · 段頭被錨住嗰段用「多生成再剪走」處理（見下面 TRIM）
 */
function talkWorkflow({ imageName, audioName, prompt, width, height, frames: fr, seed, anchorFrames = [0] }) {
  const wf = {
    1: { class_type: "UNETLoader", inputs: { unet_name: UNET, weight_dtype: "default" } },
    2: { class_type: "CLIPLoader", inputs: { clip_name: CLIP, type: "minimax", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: VAE_V } },
    4: { class_type: "VAELoader", inputs: { vae_name: VAE_A } },
    5: { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: LORA, strength_model: 1.0 } },
    16: { class_type: "LoadImage", inputs: { image: imageName } },
    17: { class_type: "LoadAudio", inputs: { audio: audioName } },
    6: {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: { clip: ["2", 0], vae: ["3", 0], prompt, width, height, length: fr, first_frame: ["16", 0] },
    },
    // 第一層：音頻錨定（frame 0 開始，節點會自動裁到影片長度）
    18: {
      class_type: "MiniMaxH3AddGuide",
      inputs: { positive: ["6", 0], latent: ["6", 1], frame_idx: 0, vae: ["3", 0], audio_vae: ["4", 0], audio: ["17", 0] },
    },
  };
  /**
   * 第二層：肖像錨定。**錨點由呼叫方指定（`anchorFrames`）**，而且：
   *   · 永遠包含 frame 0（段頭，第 2 段起會被剪走）
   *   · 其餘錨點放喺**旁白嘅自然停頓**（見 findPauses）——
   *     因為錨定會令該格停嘴，擺喺停頓位就唔會聽落「斷斷續續」
   *   · **一定唔錨尾格**（frame_idx: -1）
   */
  let prev = 18;
  const uniq = [...new Set(anchorFrames.map((x) => Math.max(0, Math.min(fr - 1, Math.round(x)))))].sort((a, b) => a - b);
  for (let k = 0; k < uniq.length; k++) {
    const id = 19 + k;
    wf[id] = {
      class_type: "MiniMaxH3AddGuide",
      inputs: { positive: [String(prev), 0], latent: ["6", 1], frame_idx: uniq[k], vae: ["3", 0], image: ["16", 0] },
    };
    prev = id;
  }
  wf[7] = { class_type: "BasicGuider", inputs: { model: ["5", 0], conditioning: [String(prev), 0] } };
  wf[8] = { class_type: "KSamplerSelect", inputs: { sampler_name: "res_multistep" } };
  wf[9] = { class_type: "BasicScheduler", inputs: { model: ["5", 0], scheduler: "simple", steps: 8, denoise: 1.0 } };
  wf[10] = { class_type: "RandomNoise", inputs: { noise_seed: seed } };
  wf[11] = {
    class_type: "SamplerCustomAdvanced",
    inputs: { noise: ["10", 0], guider: ["7", 0], sampler: ["8", 0], sigmas: ["9", 0], latent_image: ["6", 1] },
  };
  wf[12] = { class_type: "VAEDecode", inputs: { samples: ["11", 0], vae: ["3", 0] } };
  wf[13] = { class_type: "VAEDecodeAudio", inputs: { samples: ["11", 0], vae: ["4", 0] } };
  wf[14] = { class_type: "CreateVideo", inputs: { images: ["12", 0], fps: 24, audio: ["13", 0] } };
  wf[15] = { class_type: "SaveVideo", inputs: { video: ["14", 0], filename_prefix: "presenter/full", format: "auto", codec: "auto" } };
  return wf;
}

/** 逐段生成（可斷點續跑）。 */
const chunkFiles = [];
let done = 0;
const durations = [];
for (let i = 0; i < n; i++) {
  const nn = String(i + 1).padStart(2, "0");
  const chunkFile = path.join(chunkDir, `${tag}-${nn}.mp4`);
  chunkFiles.push(chunkFile);
  if (!flag("force") && existsSync(chunkFile) && statSync(chunkFile).size > 0) {
    /**
     * 續跑時**一定要重新驗證**已經存在嘅段落，唔可以見到檔案就跳過。
     *
     * 兩種「過期」都要捉：
     *   1. **畫質唔過**（驗證唔過 → 重生）
     *   2. **時長唔對**（切段參數改過 → 舊片段嘅內容邊界已經唔同 → 重生）
     *
     * 為何一定要驗時長：片段檔名係 `<tag>-NN.mp4`，唔會反映切段參數。
     * 實測踩過：由 12.25 秒段改成 6 秒段之後，第 1 段嗰個**舊 12.25 秒檔**
     * 被當成「已存在且驗證通過」而跳過 —— 佢畫質真係冇問題，所以驗證過關，
     * 但佢內容邊界係舊嘅，拼落去就會音畫錯位。
     * 參數指紋檔捉唔到呢個情況，因為**首次執行時冇基準可比**。
     * 所以最可靠嘅做法係逐個核對**實際時長**。
     */
    const expectDur = i === 0 ? videoDur : chunkDur;
    const actualDur = probe(chunkFile);
    if (Math.abs(actualDur - expectDur) > 0.12) {
      console.log(
        `▶ 第 ${i + 1}/${n} 段：已存在但時長唔對（實測 ${actualDur.toFixed(2)}s、應該 ${expectDur.toFixed(2)}s）` +
          `　→ 切段參數改過，作廢重生`,
      );
      rmSync(chunkFile, { force: true });
    } else {
      const v = validateChunk(config.ffmpeg, config.ffprobe, chunkFile);
      if (v.ok) {
        console.log(`▶ 第 ${i + 1}/${n} 段：已存在且驗證通過（亮度跨度 ${v.lumSpread.toFixed(1)}、相關性 ${v.minCorrToFirst.toFixed(4)}），跳過`);
        continue;
      }
      console.log(`▶ 第 ${i + 1}/${n} 段：已存在但驗證唔過 —— ${v.reasons.join("；")}　→ 重新生成`);
      rmSync(chunkFile, { force: true });
    }
  }
  /**
   * 1) 裁出本段音頻。
   *
   * ── 「多生成再剪走開頭」抵銷段頭錨定造成嘅停頓
   * 肖像係靜態閉嘴嘅，錨喺段頭（frame 0）會令開頭約 0.5–1 秒口部唔動。
   * 所以第 2 段起**由目標起點再推前 genDur−chunkDur 秒**開始生成，
   * 生成完之後剪走嗰一段 —— 咁樣被釘住嗰截就唔會出現在成品裡面。
   * 第 1 段唔需要（片頭本來就係靜止起手）。
   */
  const start = i * chunkDur;
  const trimStart = i === 0 ? 0 : genInnerDur - chunkDur;
  const audioFrom = Math.max(0, start - trimStart);
  const segAudio = path.join(config.outDir, ".tmp", `pres-${tag}-${nn}.mp3`);
  mkdirSync(path.dirname(segAudio), { recursive: true });
  const cut = ff(["-ss", audioFrom.toFixed(4), "-i", audioSrc, "-t", (i === 0 ? videoDur : genInnerVideoDur).toFixed(4), "-c", "copy", segAudio]);
  if (cut.status !== 0 || !existsSync(segAudio)) {
    console.error(`✖ 第 ${i + 1} 段裁音頻失敗：${(cut.stderr || "").slice(0, 200)}`);
    process.exit(1);
  }
  /**
   * 2) 本段嘅來源圖：**永遠用凍結肖像，唔用上一段尾格**。
   *
   * ── 為何唔可以鏈式（實測踩到，用戶睇片回報後確認）
   * 第一版用「上一段尾格做下一段 first_frame」去維持連戲。結果係**累積退化**：
   * 每段都建基於上一段（而上一段本身已經偏咗），於是越滾越遠。實測同一條 61 秒片：
   *
   *   段    G 通道      亮度        銳度
   *   1    45.7–46.5   42.8–43.5   125–155
   *   2    43.3–44.0   40.8–41.4   130–168
   *   3    40.3–40.9   38.2–38.8   162–180
   *   4    37.7–38.6   35.9–36.8   180–198
   *   5    35.6–35.7   34.2–34.3   199–240
   *
   * 單調遞減：G 跌 23%、亮度跌 21%。用戶描述「顏色有偏差、亮度唔同、畫面漸漸模糊、
   * 人物唔自然」—— 全部對得上。而當時所有檢查都話通過，因為**只量段內部**。
   * 呢個係「檢查方法有盲點」嘅實例：要量跨段漂移，唔可以只量段內穩定。
   *
   * ── 為何用肖像一樣連得住
   * 每段都有 0／中／−1 三點錨定同一張肖像，即係**每段結尾同下一段開頭都係嗰張肖像**，
   * 所以接縫本身就對得上，根本唔需要靠鏈式維持連戲。
   */
  const srcImage = image;

  const eta = durations.length ? `　預計剩餘 ${Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * (n - done) / 60)} 分鐘` : "";
  console.log(`▶ 第 ${i + 1}/${n} 段（音頻 ${start.toFixed(1)}–${(start + videoDur).toFixed(1)} 秒）${eta}`);

  /**
   * 生成 + **機械驗證 + 換 seed 重試**。
   *
   * 為何一定要驗證：實測踩過一段 12.25 秒嘅生成片，其中 5.5 秒突然變成
   * **完全唔同嘅場景**（同首格相關性 −0.03、亮度由 37 跳到 117），
   * 但檔案大小、幀數、時長全部正常 —— 淨係睇 metadata 完全睇唔出。
   * 唔驗證就會靜靜地出一條爛片。
   *
   * 為何要重試而唔係報錯停低：呢個係擴散模型嘅隨機失效，換個 seed 通常就得。
   * 但要**記錄落嚟**，唔可以靜靜地重試到過為止而唔出聲。
   */
  /**
   * 本段音頻窗口內嘅自然停頓 → 換算成「生成片內嘅格號」。
   * 錨點就擺喺呢啲位置，令「停嘴」變成自然（見 findPauses 嘅說明）。
   */
  const pauseSeconds = findPauses(audioSrc, audioFrom, i === 0 ? videoDur : genInnerVideoDur);
  const pauseFrames = pauseSeconds.map((p) => Math.round(p.mid * 24));
  console.log(
    pauseFrames.length
      ? `   本段搵到 ${pauseFrames.length} 個自然停頓（最長 ${pauseSeconds[0].len.toFixed(2)} 秒），錨點會擺喺呢啲位置`
      : "   ⚠ 本段搵唔到自然停頓，中段錨點會令口部短暫停住",
  );

  let accepted = false;
  let attemptLog = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !accepted; attempt++) {
    const seed = SEED + i * 1000 + attempt;
    /**
     * 重試時**逐步增加錨點**，但**全部擺喺自然停頓位**。
     *
     * 為何：中途分鏡係音頻內容誘發嘅，換 seed 有時試幾次都唔過；
     * 錨點越多模型越難偏離。但每個錨點都會令該格停嘴 ——
     * 所以加錨點嘅時候只可以揀更多「本來就應該停嘴」嘅位置，
     * 唔可以好似第一版咁隨便擺喺中間。
     */
    const wantExtra = Math.min(4, ANCHORS - 1 + (attempt - 1));
    const anchorFrames = [0, ...pauseFrames.slice(0, Math.max(0, wantExtra))];
    const t0 = Date.now();
    try {
      // 每次嘗試前先查顯存／內存，唔夠就先卸載模型——連續生成多段後
      // PyTorch 會攬住記憶體，實測第 7 段因此 CUDA OOM。
      const st = await ensureHeadroom({ minVramGb: 10, minRamGb: 6 });
      if (st.vramFreeGb < 10 || st.ramFreeGb < 6) {
        throw new Error(`記憶體不足：VRAM 空 ${st.vramFreeGb} GB、內存空 ${st.ramFreeGb} GB（卸載後仍未達標），中止本次嘗試以免 OOM`);
      }
      if (i === 0 && attempt === 1) console.log(`   ComfyUI 在線，可用 VRAM ${st.vramFreeGb} GB、內存 ${st.ramFreeGb} GB`);
      if (attempt > 1) console.log(`   ↻ 第 ${attempt} 次嘗試（seed ${seed}、錨點 ${anchorFrames.length} 點，全部喺停頓位）`);
      const imgName = await uploadFile(readFileSync(srcImage), `pres-${nn}.png`);
      const audName = await uploadFile(readFileSync(segAudio), `pres-${nn}.mp3`);
      const useFrames = i === 0 ? frames : genInnerFrames;
      const id = await submit(talkWorkflow({ imageName: imgName, audioName: audName, prompt: PROMPT, width: W, height: H, frames: useFrames, seed, anchorFrames }));
      let last = 0;
      const entry = await waitFor(id, {
        timeoutMs: 40 * 60 * 1000,
        onTick: ({ elapsedMs }) => {
          if (elapsedMs - last < 90000) return;
          last = elapsedMs;
          console.log(`     … ${Math.round(elapsedMs / 60000)} 分鐘`);
        },
      });
      const files = filesOf(entry).filter((f) => /\.(mp4|webm|mkv|mov)$/i.test(f.filename));
      if (!files.length) throw new Error("搵唔到輸出影片");
      const raw = path.join(config.outDir, ".tmp", `pres-${tag}-${nn}-raw.mp4`);
      writeFileSync(raw, await download(files[0]));

      /**
       * 剪走開頭被錨住嗰段（第 2 段起）。
       * 一定要**重新編碼**而唔可以 `-c copy`：`copy` 只可以喺關鍵格切，
       * 切出嚟嘅起點唔準（可能差幾十格），會令音畫唔同步。
       */
      if (trimStart > 0.01) {
        const tr = ff([
          "-ss", trimStart.toFixed(4), "-i", raw, "-t", chunkDur.toFixed(4),
          "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-r", "24",
          chunkFile,
        ]);
        if (tr.status !== 0 || !existsSync(chunkFile)) throw new Error(`剪走段頭失敗：${(tr.stderr || "").slice(0, 200)}`);
        rmSync(raw, { force: true });
      } else {
        renameSync(raw, chunkFile);
      }

      const v = validateChunk(config.ffmpeg, config.ffprobe, chunkFile);
      const mins = (Date.now() - t0) / 60000;
      if (!v.ok) {
        attemptLog.push(`第 ${attempt} 次（seed ${seed}）唔過：${v.reasons.join("；")}`);
        console.log(`   ✖ 第 ${attempt} 次驗證唔過：${v.reasons.join("；")}`);
        console.log(`     （亮度跨度 ${v.lumSpread?.toFixed(1)}、同首格最低相關性 ${v.minCorrToFirst?.toFixed(4)}）`);
        /**
         * **保留失敗片段**（改名而唔係刪）。
         *
         * 為何：失敗片段係診斷嘅唯一證據。第一版係直接 `rmSync`，
         * 結果睇到「跨度 33.0、相關性 0.3451」但完全冇辦法查嗰段究竟變成點。
         * 保留之後可以抽格、可以量度、亦可以攞去問人。
         */
        const keep = chunkFile.replace(/\.mp4$/, `.rejected-a${attempt}-s${seed}.mp4`);
        renameSync(chunkFile, keep);
        console.log(`     已保留失敗片段：${path.basename(keep)}`);
        continue;
      }
      durations.push(mins * 60);
      done += 1;
      accepted = true;
      console.log(
        `   ✅ 完成（${mins.toFixed(1)} 分鐘，${(statSync(chunkFile).size / 1024 / 1024).toFixed(2)} MB）` +
          `　驗證：亮度跨度 ${v.lumSpread.toFixed(1)}、同首格最低相關性 ${v.minCorrToFirst.toFixed(4)}`,
      );
    } catch (e) {
      attemptLog.push(`第 ${attempt} 次（seed ${seed}）出錯：${e.message}`);
      console.error(`   ✖ 第 ${attempt} 次出錯：${e.message}`);
    }
  }
  if (!accepted) {
    console.error(`✖ 第 ${i + 1} 段連續 ${MAX_ATTEMPTS} 次都唔通過：`);
    for (const l of attemptLog) console.error(`   · ${l}`);
    console.error("   （已完成嘅段落保留，再跑會自動續。）");
    process.exit(1);
  }
}

// ── 合併 ────────────────────────────────────────────────────────────────────
const missing = chunkFiles.filter((f) => !existsSync(f) || statSync(f).size === 0);
if (missing.length) {
  console.error(`✖ 仲欠 ${missing.length} 段，未合併。`);
  process.exit(1);
}

const listFile = path.join(config.outDir, ".tmp", `pres-${tag}-list.txt`);
writeFileSync(listFile, chunkFiles.map((f) => `file '${f.replace(/\\/g, "/")}'`).join("\n"), "utf8");
const silent = path.join(config.outDir, ".tmp", `pres-${tag}-silent.mp4`);
const concat = ff(["-f", "concat", "-safe", "0", "-i", listFile, "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-r", "24", silent]);
if (concat.status !== 0 || !existsSync(silent)) {
  console.error(`✖ 合併失敗：${(concat.stderr || "").slice(0, 300)}`);
  process.exit(1);
}

const dst = path.join(dir, `full-${tag}.mp4`);
/**
 * 另外保留一份**無聲版**。
 *
 * 為何：stage3 合成時要「主播畫面 + 我哋自己嘅 mp3」，如果直接用有聲版做輸入，
 * ffmpeg 喺兩個輸入之間揀音頻流時可能揀錯（揀咗主播片自帶嗰段重合成音頻）。
 * 用無聲版就冇得揀錯，亦唔需要加 `-map` 去改動其他模式嘅行為。
 */
const silentKeep = path.join(dir, `full-${tag}-silent.mp4`);
writeFileSync(silentKeep, readFileSync(silent));

const mux = ff([
  "-i", silent,
  "-i", audioSrc,
  "-map", "0:v:0", "-map", "1:a:0",
  "-t", total.toFixed(4),
  "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
  "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
  "-movflags", "+faststart", dst,
]);
if (mux.status !== 0 || !existsSync(dst)) {
  console.error(`✖ 配音失敗：${(mux.stderr || "").slice(0, 300)}`);
  process.exit(1);
}

const vDur = probe(dst);

/**
 * ── 跨段漂移檢查（2026-10-11 用戶睇片回報後補上）
 *
 * 為何一定要有呢個關卡：`validateChunk` 只驗證「每段自己穩唔穩定」，
 * 完全量唔到「段與段之間累積漂移」。實測第一版每段都通過驗證，
 * 但整條片嘅 G 通道由 46.5 跌到 35.6（−23%）、亮度跌 21% —— 用戶一眼就睇出。
 *
 * 方法：比較**頭 25%** 同**尾 25%** 嘅平均色／亮度／銳度。同一場景同一光線下，
 * 兩者應該幾乎一樣；有明顯差距就代表累積退化。
 */
const stats = frameStats(config.ffmpeg, dst, 20, vDur);
if (stats.length >= 8) {
  const q = Math.max(2, Math.floor(stats.length / 4));
  const head = stats.slice(0, q);
  const tail = stats.slice(-q);
  const avg = (arr, k) => arr.reduce((a, s) => a + s[k], 0) / arr.length;
  const d = {
    r: avg(tail, "r") - avg(head, "r"),
    g: avg(tail, "g") - avg(head, "g"),
    b: avg(tail, "b") - avg(head, "b"),
    luma: avg(tail, "luma") - avg(head, "luma"),
    sharp: avg(tail, "sharpness") / Math.max(1, avg(head, "sharpness")),
  };
  const pctLuma = (d.luma / Math.max(1, avg(head, "luma"))) * 100;
  console.log(`\n跨段漂移（頭 25% vs 尾 25%）：`);
  console.log(`   R ${d.r >= 0 ? "+" : ""}${d.r.toFixed(1)}　G ${d.g >= 0 ? "+" : ""}${d.g.toFixed(1)}　B ${d.b >= 0 ? "+" : ""}${d.b.toFixed(1)}`);
  console.log(`   亮度 ${d.luma >= 0 ? "+" : ""}${d.luma.toFixed(1)}（${pctLuma >= 0 ? "+" : ""}${pctLuma.toFixed(1)}%）　銳度 ${(d.sharp * 100).toFixed(0)}%`);
  const driftBad = [];
  if (Math.abs(d.g) > 4) driftBad.push(`G 通道漂移 ${d.g.toFixed(1)}（上限 ±4）`);
  if (Math.abs(d.b) > 4) driftBad.push(`B 通道漂移 ${d.b.toFixed(1)}（上限 ±4）`);
  if (Math.abs(pctLuma) > 8) driftBad.push(`亮度漂移 ${pctLuma.toFixed(1)}%（上限 ±8%）`);
  if (d.sharp > 1.35 || d.sharp < 0.74) driftBad.push(`銳度變咗 ${(d.sharp * 100).toFixed(0)}%（可接受 74–135%）`);
  if (driftBad.length) {
    console.error(`\n✖ 跨段漂移超標 —— 本片唔應該用：`);
    for (const r of driftBad) console.error(`   · ${r}`);
    console.error("   最可能原因：各段嘅 first_frame 互相鏈式繼承（要每段都用凍結肖像）。");
    process.exit(1);
  }
  console.log("   ✅ 冇累積漂移");
}

console.log(`\n✅ 全長主播片完成：${dst}`);
console.log(`   ${W}x${H}　${vDur.toFixed(2)} 秒（目標 ${total.toFixed(2)}）　${(statSync(dst).size / 1024 / 1024).toFixed(2)} MB`);
console.log(`   無聲版（stage3 用）：${silentKeep}`);
console.log(`\n下一步：node check-presenter.mjs --video "${dst}" --control "assets\\presenter\\motion-flf-${W}x${H}.mp4"`);
