#!/usr/bin/env node
// 第 4C 環（實驗）：音頻錨定 —— 令 H3 直接生成對口型嘅主播片
//
//   node gen-presenter-talk.mjs --audio out/voice/<base>.mp3 --seconds 5.17
//   node gen-presenter-talk.mjs --audio <mp3> --seconds 15 --seed 123
//
// 產出：assets/presenter/talk-<W>x<H>.mp4
//
// ── 為何要試呢個（而唔係即刻裝 LatentSync／MuseTalk）
// 傳統做法要裝「換嘴」模型（LatentSync／MuseTalk），但：
//   · 兩者都要特定 torch／mmcv 版本，塞入現有 ComfyUI 有可能撞崩 H3
//   · 要獨立環境 ＋ 再拖幾 GB（呢條鏈路實測只有 ~1 MB/s）
//   · 有已知失效模式：嘴部方框、假牙、身份漂移、長片同步漂移
//
// 但 H3 本身係**影音聯合模型**（t2va / fl2va / ref2va 嘅 "a" 就係 audio），
// 而 `MiniMaxH3AddGuide` 可以**錨定一段音頻**：
//
//   "Soundtrack to anchor starting at the same frame index, cropped to the video's
//    remaining duration."　（節點原始碼 tooltip）
//
// 如果錨定我哋嘅 TTS 音頻之後，模型會生成同該音頻一致嘅口型，
// 咁就**完全唔需要裝任何口型模型** —— 少一個依賴、少一次下載、少一組失效模式。
//
// 所以一定要先試呢個「最簡單嘅一環」，唔通過才去裝重型方案。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";
import { comfyStats, download, filesOf, freeVram, inputFiles, submit, uploadFile, waitFor } from "./lib/comfy.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}

const dir = path.join(import.meta.dirname, "assets", "presenter");
const audioSrc = arg("audio", null);
const SECONDS = Number(arg("seconds", "5.17"));
const SEED = Number(arg("seed", "20261011"));
const W = Number(arg("width", "832"));
const H = Number(arg("height", "1216"));
const image = arg("image", path.join(dir, "presenter.png"));

if (!audioSrc || !existsSync(audioSrc)) {
  console.error("要指定 --audio <mp3>（唔存在或者冇指定）");
  process.exit(1);
}
if (!existsSync(image)) {
  console.error(`搵唔到主播肖像：${image}\n先跑：node gen-presenter.mjs --sex both --count 8　然後 pick-presenter.mjs`);
  process.exit(1);
}

/** 合法幀數：必須 ≡ 5 (mod 17)，訓練範圍約 124–362 幀。 */
const pmod = (x, n) => ((x % n) + n) % n;
const framesFor = (s) => {
  const base = Math.max(5, Math.round(s * 24));
  return base + pmod(5 - pmod(base, 17), 17);
};
const FRAMES = framesFor(SECONDS);
const VIDEO_SECONDS = FRAMES / 24;

const PROMPT =
  "A professional news presenter in a studio, speaking directly to the camera with clear natural speech. " +
  "Natural expressive lip movement matching the speech, occasional blinking, subtle head movement, " +
  "the exact same face, hairstyle, clothing and background as the first frame. " +
  "Static locked-off camera, no camera movement, no zoom, no cuts. " +
  "No text, no watermark, no logo, no other people";

const UNET = "minimax_h3_fl2va_pruned_int8_convrot.safetensors";
const CLIP = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors";
const VAE_V = "minimax_h3_video_vae_int8_convrot.safetensors";
const VAE_A = "minimax_h3_audio_vae_fp32.safetensors";
const LORA = "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors";

/**
 * 音頻錨定工作圖。
 *
 * 關鍵接線：
 *   6  MiniMaxH3ImageToVideo → [positive, latent]
 *   18 MiniMaxH3AddGuide(positive=6:0, latent=6:1, frame_idx=0, audio=17:0)
 *      ← 呢一步把 TTS 音頻錨入 latent，之後 sampler 就要生成同音頻一致嘅畫面
 *   7  BasicGuider(model, conditioning=18:0)
 *
 * 為何 frame_idx=0：整段片都要跟呢段音頻，所以由第一格開始錨。
 * 節點會自動把音頻裁到「影片剩餘長度」，所以音頻長過影片冇問題。
 */
function talkWorkflow({ imageName, audioName, prompt, width, height, frames, seed }) {
  return {
    1: { class_type: "UNETLoader", inputs: { unet_name: UNET, weight_dtype: "default" } },
    2: { class_type: "CLIPLoader", inputs: { clip_name: CLIP, type: "minimax", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: VAE_V } },
    4: { class_type: "VAELoader", inputs: { vae_name: VAE_A } },
    5: { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: LORA, strength_model: 1.0 } },
    16: { class_type: "LoadImage", inputs: { image: imageName } },
    17: { class_type: "LoadAudio", inputs: { audio: audioName } },
    6: {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: { clip: ["2", 0], vae: ["3", 0], prompt, width, height, length: frames, first_frame: ["16", 0] },
    },
    18: {
      class_type: "MiniMaxH3AddGuide",
      inputs: {
        positive: ["6", 0],
        latent: ["6", 1],
        frame_idx: 0,
        vae: ["3", 0],
        audio_vae: ["4", 0],
        audio: ["17", 0],
      },
    },
    7: { class_type: "BasicGuider", inputs: { model: ["5", 0], conditioning: ["18", 0] } },
    8: { class_type: "KSamplerSelect", inputs: { sampler_name: "res_multistep" } },
    9: { class_type: "BasicScheduler", inputs: { model: ["5", 0], scheduler: "simple", steps: 8, denoise: 1.0 } },
    10: { class_type: "RandomNoise", inputs: { noise_seed: seed } },
    11: {
      class_type: "SamplerCustomAdvanced",
      inputs: { noise: ["10", 0], guider: ["7", 0], sampler: ["8", 0], sigmas: ["9", 0], latent_image: ["6", 1] },
    },
    12: { class_type: "VAEDecode", inputs: { samples: ["11", 0], vae: ["3", 0] } },
    13: { class_type: "VAEDecodeAudio", inputs: { samples: ["11", 0], vae: ["4", 0] } },
    14: { class_type: "CreateVideo", inputs: { images: ["12", 0], fps: 24, audio: ["13", 0] } },
    15: { class_type: "SaveVideo", inputs: { video: ["14", 0], filename_prefix: "presenter/talk", format: "auto", codec: "auto" } },
  };
}

try {
  const st = await comfyStats();
  console.log(`ComfyUI：在線，可用 VRAM ${st.vramFreeGb}／${st.vramTotalGb} GB`);
} catch (e) {
  console.error(`✖ 連唔到本機 ComfyUI（${e.message}）`);
  process.exit(1);
}
await freeVram();
await new Promise((r) => setTimeout(r, 3000));

// 1) 把音頻裁到目標長度，再上傳（幀數同音頻長度必須對上）
const tmpAudio = path.join(config.outDir, ".tmp", `talk-${Math.round(VIDEO_SECONDS * 100)}s.mp3`);
mkdirSync(path.dirname(tmpAudio), { recursive: true });
const cut = spawnSync(
  config.ffmpeg,
  ["-hide_banner", "-loglevel", "error", "-y", "-i", audioSrc, "-t", VIDEO_SECONDS.toFixed(4), "-c", "copy", tmpAudio],
  { encoding: "utf8" },
);
if (cut.status !== 0 || !existsSync(tmpAudio)) {
  console.error(`✖ 裁音頻失敗：${(cut.stderr || "").slice(0, 300)}`);
  process.exit(1);
}

const dst = path.join(dir, `talk-${W}x${H}.mp4`);
console.log(`肖像：${image}`);
console.log(`音頻：${audioSrc} → 裁到 ${VIDEO_SECONDS.toFixed(2)} 秒（${(statSync(tmpAudio).size / 1024).toFixed(0)} KB）`);
console.log(`生成：${W}x${H}　${FRAMES} 幀／24fps＝${VIDEO_SECONDS.toFixed(2)} 秒　seed ${SEED}`);
console.log(`輸出：${dst}\n`);

let imageName;
let audioName;
try {
  imageName = await uploadFile(readFileSync(image), "presenter-src.png");
  audioName = await uploadFile(readFileSync(tmpAudio), `talk-${SEED}.mp3`);
  console.log(`✅ 已上傳 肖像=${imageName}　音頻=${audioName}`);
  const files = await inputFiles();
  if (!files.includes(audioName)) {
    console.error(`⚠ 音頻上傳後唔喺 LoadAudio 清單內（前幾個：${files.slice(0, 5).join(", ")}）`);
    process.exit(1);
  }
} catch (e) {
  console.error(`✖ 上傳失敗：${e.message}`);
  process.exit(1);
}

const t0 = Date.now();
let entry;
try {
  const id = await submit(talkWorkflow({ imageName, audioName, prompt: PROMPT, width: W, height: H, frames: FRAMES, seed: SEED }));
  console.log(`▶ 已排入佇列，prompt_id = ${id}`);
  let last = 0;
  entry = await waitFor(id, {
    timeoutMs: 30 * 60 * 1000,
    onTick: ({ elapsedMs, running, pending }) => {
      if (elapsedMs - last < 45000) return;
      last = elapsedMs;
      console.log(`   … ${Math.round(elapsedMs / 1000)} 秒（執行中 ${running}、排隊 ${pending}）`);
    },
  });
} catch (e) {
  console.error(`✖ 生成失敗：${e.message}`);
  process.exit(1);
}

const files = filesOf(entry).filter((f) => /\.(mp4|webm|mkv|mov)$/i.test(f.filename));
if (!files.length) {
  console.error("✖ 工作完成但搵唔到輸出影片");
  process.exit(1);
}
mkdirSync(dir, { recursive: true });
writeFileSync(dst, await download(files[0]));
console.log(`\n✅ 音頻錨定片完成：${dst}`);
console.log(`   ${(statSync(dst).size / 1024 / 1024).toFixed(2)} MB　耗時 ${((Date.now() - t0) / 60000).toFixed(1)} 分鐘`);
console.log("\n下一步：逐格睇口型有冇跟住講嘢。跟得上就唔需要裝 LatentSync／MuseTalk。");
