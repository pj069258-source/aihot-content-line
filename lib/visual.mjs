// AI 視覺層（第 1 層）嘅共用定義：分鏡計劃、生成工作圖、安全審查。
//
// 為何要共用一個模組：分鏡計劃（stage2b）同渲染（gen-ai-bg）一定要用**同一套**
// 風格尾綴、同一條幀數公式、同一份禁用詞清單。分開寫就會出現「計劃過審但渲染出街」
// 或者「兩邊算法唔同、片段長度對唔上」嘅情況。
//
// ─────────────────────────────────────────────────────────────
// 【為何只用抽象視覺，唔用官方產品圖】
//
// 2026-10-11 查證（路線 A）：NVIDIA 官方文件**冇**授予任何重複使用其影像嘅權利，而且相反：
//   · https://www.nvidia.com/en-us/about-nvidia/legal-info/logo-brand-usage/
//     「這些資產不得以任何未經 NVIDIA 書面明確授權的方式使用」，
//     並且明確寫住「切勿使用含有 NVIDIA 品牌同影像嘅第三方網站素材，**包括編輯用途影像**」
//     （"Do not use artwork from third-party websites that contains NVIDIA branding and
//      imagery. This includes editorial imagery."）
//     另有「切勿模仿或仿效 NVIDIA 嘅品牌與視覺風格（即使你係夥伴）」。
//   · https://www.nvidia.com/en-us/about-nvidia/pr-guidelines/
//     第三方新聞稿／博客提及 NVIDIA **須事先取得 NVIDIA PR 書面批准**（需 7 個工作天），
//     且不得使用 NVIDIA 標誌或樣板文字。
//
// 所以「產品已公開發售、好多人網上發佈」**唔等於**可以用佢嘅圖：
// 公開可得 ≠ 授權、多人轉發 ≠ 合法、轉載 ≠ 免責。頻道被 YouTube 判定侵權係不對稱風險
// （三次即終止頻道），而 YouTube 唔係法院，唔會審理「合理使用」抗辯。
//
// 結論：本層**只生成抽象概念視覺**（純自身產出、100% 自有），
// 並且刻意避開綠色主調（NVIDIA 品牌色）同任何硬件外觀，以免構成視覺模仿。
// ─────────────────────────────────────────────────────────────
import { config } from "../config.mjs";

/** 生成片段長度（秒）。幀數由範本公式換算，所以實際長度係 124/24 = 5.1667 秒。 */
export const SHOT_SECONDS = 5;

/**
 * 合法幀數換算（MiniMax H3 範本公式）：
 *   length = max(5, round(秒數 × 24)) + (5 − (base mod 17)) mod 17
 *
 * 注意 JS 嘅 `%` 對負數會保留負號，唔係數學取模，所以要自己包一層 pmod。
 * 唔用呢條公式直接填任意幀數，H3 會拒絕或者出錯格。
 */
export const pmod = (x, n) => ((x % n) + n) % n;

export function framesFor(seconds) {
  const base = Math.max(5, Math.round(seconds * 24));
  return base + pmod(5 - pmod(base, 17), 17);
}

export const SHOT_FRAMES = framesFor(SHOT_SECONDS);
/** 一條生成片段嘅實際長度（秒）。 */
export const SHOT_ACTUAL_SECONDS = SHOT_FRAMES / 24;

/**
 * 每段（SRT 一句）可以用幾多條生成片段。
 *
 * 為何要算而唔係任由模型決定：片段係固定 5.1667 秒，要拼成 D 秒嘅段落就得改變播放速度
 * （`setpts`）。太慢會似定格、太快會似快鏡。實測可接受範圍定為 0.69×–1.45×：
 *   k_min = ceil(D / (5.1667 × 1.45))   太慢嘅下限
 *   k_max = floor(D / (5.1667 × 0.69))  太快嘅上限
 * 兩個界限都係「硬」嘅，所以喺計劃階段就要計清楚，唔可以等到渲染才發現拼唔埋。
 */
export const STRETCH_MAX = 1.45;
export const STRETCH_MIN = 1 / STRETCH_MAX;

export function shotCountRange(seconds) {
  const max = Math.max(1, Math.floor(seconds / (SHOT_ACTUAL_SECONDS * STRETCH_MIN)));
  const min = Math.max(1, Math.ceil(seconds / (SHOT_ACTUAL_SECONDS * STRETCH_MAX)));
  return { min: Math.min(min, max), max: Math.max(1, Math.min(3, max)) };
}

/**
 * 風格尾綴。由渲染器**強制附加**，唔經模型 —— 咁樣「色調、避開文字、避開人物」
 * 就唔可能被分鏡模型漏掉或者改寫。
 *
 * 色調刻意用「深藍／青／紫」而唔用綠色：NVIDIA 品牌指南明文禁止模仿其視覺風格，
 * 綠色主調正正係最容易構成模仿嘅一項。
 */
export const STYLE_TAIL =
  ", abstract conceptual visualisation, deep navy blue and cyan and violet palette, " +
  "volumetric light, fine particle detail, slow continuous cinematic camera push, " +
  "shallow depth of field, dark moody lighting, high detail, " +
  "no green, no text, no letters, no numbers, no logo, no watermark, " +
  "no user interface, no people, no real product";

/** 把分鏡提示詞組成最終送出嘅提示詞。 */
export const composeShotPrompt = (shot) => `${String(shot).trim()}${STYLE_TAIL}`;

/**
 * 分鏡提示詞嘅安全審查。
 *
 * 為何要機器審查而唔係只靠 prompt：模型係機率性嘅，寫喺 system prompt 嘅禁令
 * 只係「傾向」而唔係「保證」。呢啲項目一違反就係合規或者版權問題，唔可以靠傾向。
 * 做法同 stage1 對口播稿嘅做法一致：生成之後機械檢查，唔過就重問。
 */
const BANNED = [
  [/\b(nvidia|geforce|\brtx\b|\bdgx\b|spark|blackwell|cuda|tensor\s*core|grace\s*hopper)\b/i, "NVIDIA 品牌或產品名"],
  [/\b(logo|wordmark|watermark|trademark|emblem)\b/i, "標誌／水印"],
  [
    /\b(text|letter|letters|word|words|alphabet|typography|caption|captions|subtitle|subtitles|signage|sign|label|labels|number|numbers|digit|digits|code|coding|screen|screens|monitor|dashboard|chart|charts|graph|graphs|ui|interface|hud|readout)\b/i,
    "文字／數字／介面（生成出嚟會變亂碼，而且等於捏造數據）",
  ],
  [/\bgreen\b/i, "綠色（NVIDIA 品牌色，避免視覺模仿）"],
  [/\b(man|men|woman|women|person|people|human|humans|face|faces|hand|hands|child|children|portrait|worker|engineer)\b/i, "人物（避免肖像同擬真人物）"],
  [/\b(gpu|graphics\s*card|pc\s*case|tower|mini\s*pc|desktop\s*computer|laptop|smartphone|server\s*rack|pcb)\b/i, "真實硬件外觀（避免捏造產品影像）"],
];

/** 逐條提示詞審查，回傳違規清單（空陣列＝全部合格）。 */
export function auditShotPrompt(shot, where) {
  const s = String(shot ?? "");
  const bad = [];
  if (!s.trim()) bad.push({ where, reason: "空白提示詞" });
  if (s.length > 600) bad.push({ where, reason: `提示詞過長（${s.length} 字，上限 600）` });
  if (/[\u4e00-\u9fff]/.test(s)) bad.push({ where, reason: "提示詞必須為英文（模型對英文提示詞較穩定）" });
  for (const [re, reason] of BANNED) {
    const m = re.exec(s);
    if (m) bad.push({ where, reason: `${reason}：命中「${m[0]}」`, shot: s.slice(0, 120) });
  }
  return bad;
}

/** 審查整份分鏡計劃。 */
export function auditVisualPlan(plan) {
  const bad = [];
  if (!Array.isArray(plan?.segments) || !plan.segments.length) return [{ where: "plan", reason: "冇 segments" }];
  for (const seg of plan.segments) {
    const where = `第 ${seg.index} 段`;
    const need = shotCountRange(Number(seg.seconds) || 0);
    const shots = Array.isArray(seg.shots) ? seg.shots : [];
    if (shots.length < need.min || shots.length > need.max) {
      bad.push({ where, reason: `片段數 ${shots.length} 唔在允許範圍 ${need.min}–${need.max}（該段 ${(Number(seg.seconds) || 0).toFixed(2)} 秒）` });
    }
    shots.forEach((s, i) => bad.push(...auditShotPrompt(s, `${where} 第 ${i + 1} 條`)));
  }
  return bad;
}

// ── ComfyUI 工作圖（MiniMax H3 文字生視頻，API 格式）────────────────────────
// 節點圖同 `driver-setup/submit-h3.js`（已審查、已實測）一致，只係改成可參數化。
const UNET = "minimax_h3_fl2va_pruned_int8_convrot.safetensors";
const CLIP = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors";
const VAE_VIDEO = "minimax_h3_video_vae_int8_convrot.safetensors";
const VAE_AUDIO = "minimax_h3_audio_vae_fp32.safetensors";
const LORA_TURBO = "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors";

/** 組合一件 H3 文字生視頻工作。turbo LoRA + 8 步。 */
export function shotWorkflow({ prompt, width, height, frames = SHOT_FRAMES, seed, prefix }) {
  return {
    1: { class_type: "UNETLoader", inputs: { unet_name: UNET, weight_dtype: "default" } },
    2: { class_type: "CLIPLoader", inputs: { clip_name: CLIP, type: "minimax", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: VAE_VIDEO } },
    4: { class_type: "VAELoader", inputs: { vae_name: VAE_AUDIO } },
    5: { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: LORA_TURBO, strength_model: 1.0 } },
    6: {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: { clip: ["2", 0], vae: ["3", 0], prompt, width, height, length: frames },
    },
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
}

// ── SRT 解析 ────────────────────────────────────────────────────────────────
// 只為咗攞每句嘅時間邊界。時間軸係「唯一真相」：分鏡計劃只負責提示詞，
// 段落幾長、喺第幾秒切，一律以 SRT 為準（避免兩份資料各有各講）。
const srtSeconds = (t) => {
  const m = /^(\d+):(\d+):(\d+)[,.](\d+)$/.exec(t.trim());
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
};

/**
 * 解析 SRT 成 `[{ index, start, end, text }]`。
 * `\r\n` 一定要先正規化 —— 實測踩過：`split(/\n{2,}/)` 對 CRLF 完全唔會命中，
 * 結果只抓到第一句（8.07 秒）而唔自知。
 */
export function parseSrt(raw) {
  const text = String(raw).replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  const cues = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (!lines.length) continue;
    const timeLine = lines.find((l) => l.includes("-->"));
    if (!timeLine) continue;
    const [a, b] = timeLine.split("-->");
    const start = srtSeconds(a ?? "");
    const end = srtSeconds(b ?? "");
    if (start === null || end === null) continue;
    const idx = lines.indexOf(timeLine);
    cues.push({
      index: Number(lines[0]) || cues.length + 1,
      start,
      end,
      text: lines.slice(idx + 1).join(" ").trim(),
    });
  }
  return cues.sort((x, y) => x.start - y.start);
}

/**
 * 由 SRT 砌出連續、無縫、無重疊嘅段落。
 *
 * 為何唔直接用 `cue.start → cue.end`：實測 SRT 內相鄰句係**有 50 毫秒重疊**嘅
 * （第 1 句 10.637 結束、第 2 句 10.587 開始），而且句與句之間有空隙、
 * 最後一句亦唔一定等於音頻總長。用「本句開始 → 下一句開始」就自動連續兼無縫，
 * 畫面切換點亦正好對上旁白換句嘅一刻（就係「視覺同旁白同步」呢件事本身）。
 */
export function segmentsFromSrt(cues, totalSeconds) {
  return cues.map((c, i) => {
    const start = i === 0 ? 0 : c.start;
    const end = i + 1 < cues.length ? cues[i + 1].start : totalSeconds;
    return { index: i + 1, start, end, seconds: end - start, cue: c.text };
  });
}

/** 生成片段存放位置。 */
export const aiDirOf = (base) => `${config.outDir}\\ai\\${base}`;
export const bgFileOf = (base, w, h) => `${aiDirOf(base)}\\bg-${w}x${h}.mp4`;
export const shotFileOf = (base, n) => `${aiDirOf(base)}\\shots\\shot-${String(n).padStart(2, "0")}.mp4`;
