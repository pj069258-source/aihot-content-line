#!/usr/bin/env node
// 第 4B 環：主播肖像 → 5 秒自然動作片（MiniMax H3 圖生視頻，重用已審查嘅工具）
//
//   node gen-presenter-motion.mjs                          # 用 assets/presenter/presenter.png
//   node gen-presenter-motion.mjs --image <任何圖>          # 指定來源圖（測試用）
//   node gen-presenter-motion.mjs --seconds 5 --seed 123
//
// 產出：assets/presenter/motion-<W>x<H>.mp4
//
// ── 為何一定要有呢一步
// LatentSync／MuseTalk 呢類口型模型係「換嘴」模型：佢哋要一段**現成有人喺度郁嘅片**。
// 直接由一張靜態圖換嘴，出嚟會係「會講嘢嘅相」—— 頭唔郁、眼唔眨，非常恐怖谷。
// 所以先用 H3 由肖像生成一段自然動作片（呼吸、眨眼、微轉頭），再喺上面套口型。
//
// ── 為何呢一步唔用「講嘢」提示詞
// 呢段片嘅嘴形會被口型模型完全覆蓋，所以**唔應該**叫 H3 生成講嘢動作 ——
// 生成得越中性，口型模型越容易對得準。提示詞刻意寫「閉嘴、中性表情」。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { comfyStats, download, filesOf, freeVram, submit, uploadImage, waitFor } from "./lib/comfy.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}

const dir = path.join(import.meta.dirname, "assets", "presenter");
const src = arg("image", path.join(dir, "presenter.png"));
const SECONDS = Number(arg("seconds", "5"));
const SEED = Number(arg("seed", "20261011"));
const W = Number(arg("width", "832"));
const H = Number(arg("height", "1216"));
/**
 * 模式：
 *   flf（預設）＝ fl2va：`first_frame` 餵入肖像。
 *     ✅ 實測（2026-10-11）**身份完全保持**：124 格全部同一張臉、同一髮型、同一服裝、
 *     同一背景，而且有自然眨眼同微笑。**關鍵在提示詞**，見下面 MOTION.flf 嘅說明。
 *   ref        ＝ ref2va：用 `<Picture 1>` 標籤。
 *     ⚠ 實測**鎖唔住身份**：餵入肖像，出嚟係另一個人。原因可能係機上只有
 *     `fl2v_turbo` LoRA（為 fl2v 訓練），套落 ref2va 會蓋過參考條件 ——
 *     機上冇 ref2v 專用 LoRA。所以生成主播唔用呢個模式。
 */
const MODE = arg("mode", "flf");
/** ref_image_size：match＝縮到生成尺寸（快）；max＝2048 短邊（身份最準，慢幾倍）。 */
const REF_SIZE = arg("ref-size", "match");
/** --prompt 可以直接覆寫提示詞（測試用，唔使改檔）。 */
const PROMPT_OVERRIDE = arg("prompt", null);

/**
 * 合法幀數。ref2va 節點嘅 `length` 係 step=17、default 124，訓練範圍約 124–362 幀
 * （5.2–15.1 秒）。公式同 lib/visual.mjs 一致：令 length ≡ 5 (mod 17)。
 */
const pmod = (x, n) => ((x % n) + n) % n;
const framesFor = (s) => {
  const base = Math.max(5, Math.round(s * 24));
  return base + pmod(5 - pmod(base, 17), 17);
};
const FRAMES = framesFor(SECONDS);

/**
 * 提示詞。**呢度係整個主播流程最關鍵嘅一步**，實測踩過一次大坑：
 *
 * ❌ 錯：「photorealistic studio video of **a professional news presenter**, …」
 *    → 模型會**照提示詞重新生成**一個人，完全無視你餵入嘅肖像（出嚟係另一個人）。
 * ❌ 錯：ref 模式「The person in <Picture 1> is a professional news presenter…」
 *    → 同樣會生成另一個人。
 * ✅ 對：「camera locked off … the person **continues** to sit in exactly the same position …
 *    **keep the identical face, hairstyle, clothing, background and lighting as the first frame.
 *    Nothing in the scene changes except small natural movements.**」
 *    → 實測 124 格身份完全保持，而且有自然眨眼同微笑。
 *
 * 道理：你一描述「佢係咩人」，模型就會當成「生成指令」而唔係「保持指令」。
 * 要鎖住身份，提示詞必須講「**不變**」，唔可以講「佢係邊個」。
 *
 * 亦刻意要「閉嘴、中性」：嘴形之後會被口型模型完全覆蓋，生成得越中性越易對準。
 */
const MOTION = {
  flf:
    "The camera is completely locked off and does not move at all. " +
    "The person continues to sit calmly in exactly the same position, breathing slowly, " +
    "blinking occasionally, with very slight natural movement of the head and shoulders. " +
    "Keep the identical face, identical hairstyle, identical clothing, identical background " +
    "and identical lighting as the first frame. " +
    "Nothing in the scene changes except small natural movements. " +
    "No camera movement, no zoom, no cuts, no text, no watermark, no logo",
  ref:
    "The camera is completely locked off and does not move at all. " +
    "The person in <Picture 1> continues to sit calmly in exactly the same position, breathing slowly, " +
    "blinking occasionally, with very slight natural movement of the head and shoulders. " +
    "Keep the identical face, hairstyle, clothing, background and lighting as <Picture 1>. " +
    "Nothing in the scene changes except small natural movements. " +
    "No camera movement, no zoom, no cuts, no text, no watermark, no logo",
};

const UNET_FLF = "minimax_h3_fl2va_pruned_int8_convrot.safetensors";
const UNET_REF = "minimax_h3_ref2va_pruned_fp8_scaled.safetensors";
const CLIP = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors";
const VAE_V = "minimax_h3_video_vae_int8_convrot.safetensors";
const VAE_A = "minimax_h3_audio_vae_fp32.safetensors";
const LORA = "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors";

/**
 * 兩種模式嘅工作圖。
 *
 * ref 模式用 `MiniMaxH3ReferenceToVideo`：autogrow 輸入喺 API 格式係**一個 dict**
 * （`ref_images: { ref_image_1: [node, slot] }`），**唔係**扁平嘅 `ref_image_1` 頂層鍵。
 * 實測踩過：用扁平鍵會直接爆 `execute() got an unexpected keyword argument 'ref_image_1'`。
 * 節點原始碼係 `for img in (ref_images or {}).values()`，即係佢收一個 mapping。
 *
 * 輸出係 [positive, latent]，所以 `BasicGuider` 收 conditioning、`SamplerCustomAdvanced` 收 latent。
 */
function workflow({ mode, imageName, prompt, width, height, frames, seed, prefix, refSize }) {
  const unet = mode === "ref" ? UNET_REF : UNET_FLF;
  const base = {
    1: { class_type: "UNETLoader", inputs: { unet_name: unet, weight_dtype: "default" } },
    2: { class_type: "CLIPLoader", inputs: { clip_name: CLIP, type: "minimax", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: VAE_V } },
    4: { class_type: "VAELoader", inputs: { vae_name: VAE_A } },
    5: { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: LORA, strength_model: 1.0 } },
    16: { class_type: "LoadImage", inputs: { image: imageName } },
    7: { class_type: "BasicGuider", inputs: { model: ["5", 0], conditioning: ["6", 0] } },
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
    15: { class_type: "SaveVideo", inputs: { video: ["14", 0], filename_prefix: prefix, format: "auto", codec: "auto" } },
  };
  if (mode === "ref") {
    base[6] = {
      class_type: "MiniMaxH3ReferenceToVideo",
      inputs: {
        clip: ["2", 0],
        vae: ["3", 0],
        audio_vae: ["4", 0],
        prompt,
        width,
        height,
        length: frames,
        ref_image_size: refSize,
        ref_images: { ref_image_1: ["16", 0] },
      },
    };
  } else {
    base[6] = {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: { clip: ["2", 0], vae: ["3", 0], prompt, width, height, length: frames, first_frame: ["16", 0] },
    };
  }
  return base;
}

if (!existsSync(src)) {
  console.error(`搵唔到來源圖：${src}`);
  console.error("先跑：node gen-presenter.mjs --count 4　然後 node pick-presenter.mjs --file <檔名>");
  process.exit(1);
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

const dst = path.join(dir, `motion-${MODE}-${W}x${H}.mp4`);
console.log(`來源圖：${src}（${(statSync(src).size / 1024).toFixed(0)} KB）`);
console.log(`模式：${MODE === "ref" ? "ref2va（鎖身份，用 <Picture 1>）" : "fl2va（first frame，⚠ 鎖唔住身份）"}`);
console.log(`生成：${W}x${H}　${FRAMES} 幀／24fps＝${(FRAMES / 24).toFixed(2)} 秒　seed ${SEED}`);
if (MODE === "ref") console.log(`ref_image_size：${REF_SIZE}${REF_SIZE === "max" ? "（身份最準，但會慢幾倍）" : ""}`);
console.log(`輸出：${dst}\n`);

// 1) 上傳來源圖
let imageName;
try {
  imageName = await uploadImage(readFileSync(src), `presenter-src${path.extname(src)}`);
  console.log(`✅ 已上傳圖片 → ${imageName}`);
} catch (e) {
  console.error(`✖ 上傳失敗：${e.message}`);
  process.exit(1);
}

// 2) 送出圖生視頻工作
const t0 = Date.now();
let entry;
try {
  const id = await submit(
    workflow({
      mode: MODE,
      imageName,
      prompt: PROMPT_OVERRIDE ?? MOTION[MODE],
      width: W,
      height: H,
      frames: FRAMES,
      seed: SEED,
      prefix: "presenter/motion",
      refSize: REF_SIZE,
    }),
  );
  console.log(`▶ 已排入佇列，prompt_id = ${id}（實測每件約 2.5–3 分鐘）`);
  let last = 0;
  entry = await waitFor(id, {
    timeoutMs: 20 * 60 * 1000,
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
console.log(`\n✅ 主播動作片完成：${dst}`);
console.log(`   ${(statSync(dst).size / 1024 / 1024).toFixed(2)} MB　耗時 ${((Date.now() - t0) / 60000).toFixed(1)} 分鐘`);
console.log("\n下一步：睇清楚面部有冇漂移／變形。唔過就唔好做落去。");
