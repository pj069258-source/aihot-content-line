#!/usr/bin/env node
// 檢查：AI 生成片段有冇「綠色主調」（＝視覺上模仿 NVIDIA 品牌風格）
//
//   node check-ai-visuals.mjs
//
// 為何要機械檢查而唔係靠肉眼：NVIDIA 品牌指南明文寫住
// 「切勿模仿或仿效 NVIDIA 嘅品牌與視覺風格（即使你係夥伴）」
// （https://www.nvidia.com/en-us/about-nvidia/legal-info/logo-brand-usage/）。
// 而綠色正是佢品牌色。模型係機率性嘅 —— prompt 寫咗「no green」只係傾向，
// 所以要有機械閘去量，唔可以靠「睇落唔似」。
//
// 色相可以客觀分辨兩者，所以呢個檢查係有效嘅（唔係主觀判斷）：
//   NVIDIA 品牌綠 #76B900 → 色相 ≈ 82°
//   本頻道品牌 teal #3FB6A8 → 色相 ≈ 173°（青色，唔喺綠色帶）
// 判定用「色相 70–160° ＋ 有一定飽和度 ＋ 唔算太暗」，即黃綠至青綠帶。
//
// 同時量平均亮度：AI 背景太光會令字幕同 AI 披露讀唔清，
// 而披露讀唔清＝標識義務有實質缺口（所以係合規問題，唔止美觀問題）。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";

const SW = 64;
const SH = 112;
/** 綠色帶（色相度數）。NVIDIA 綠 ≈ 82°，喺正中間。 */
const GREEN_FROM = 70;
const GREEN_TO = 160;
const GREEN_SAT_MIN = 0.3;
const GREEN_VAL_MIN = 0.2;
/** 綠色帶像素佔比上限。實測本頻道品牌 teal 唔會被計入。 */
const GREEN_RATIO_MAX = 0.06;
/** 平均亮度上限（0–1）。太光＝字幕對比度冇保證。 */
const LUM_MAX = 0.3;

const aiRoot = path.join(config.outDir, "ai");
if (!existsSync(aiRoot)) {
  console.log("未有任何 AI 背景（out/ai 唔存在）—— 呢一層仲未開始用，檢查略過。");
  process.exit(0);
}

/** 抽 5 格（頭、1/4、1/2、3/4、尾）縮到 64×112 嘅 raw RGB。 */
function sampleFrames(file) {
  const r = spawnSync(
    config.ffmpeg,
    [
      "-hide_banner", "-loglevel", "error", "-i", file,
      "-vf", `select='eq(n\\,2)+eq(n\\,31)+eq(n\\,62)+eq(n\\,93)+eq(n\\,121)',scale=${SW}:${SH}`,
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  return r.stdout ?? Buffer.alloc(0);
}

function measure(file) {
  const buf = sampleFrames(file);
  const px = SW * SH;
  const frames = Math.floor(buf.length / (px * 3));
  let green = 0;
  let total = 0;
  let lum = 0;
  for (let i = 0; i + 2 < buf.length; i += 3) {
    const r = buf[i] / 255;
    const g = buf[i + 1] / 255;
    const b = buf[i + 2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d > 0) {
      if (max === r) h = 60 * (((g - b) / d) % 6);
      else if (max === g) h = 60 * ((b - r) / d + 2);
      else h = 60 * ((r - g) / d + 4);
    }
    if (h < 0) h += 360;
    const s = max === 0 ? 0 : d / max;
    if (h >= GREEN_FROM && h <= GREEN_TO && s > GREEN_SAT_MIN && max > GREEN_VAL_MIN) green += 1;
    lum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    total += 1;
  }
  return {
    frames,
    greenRatio: total ? green / total : 0,
    meanLum: total ? lum / total : 0,
  };
}

const bases = readdirSync(aiRoot).filter((b) => statSync(path.join(aiRoot, b)).isDirectory());
if (!bases.length) {
  console.log("out/ai 內冇任何 base —— 略過。");
  process.exit(0);
}

let bad = 0;
let checked = 0;
console.log(`AI 視覺審查（綠色帶 ${GREEN_FROM}–${GREEN_TO}°、飽和 >${GREEN_SAT_MIN}、亮度 >${GREEN_VAL_MIN}）`);
console.log(`門檻：綠色帶像素 ≤ ${(GREEN_RATIO_MAX * 100).toFixed(0)}%　平均亮度 ≤ ${LUM_MAX}\n`);

for (const base of bases) {
  const dir = path.join(aiRoot, base, "shots");
  if (!existsSync(dir)) continue;
  const shots = readdirSync(dir).filter((f) => f.endsWith(".mp4")).sort();
  if (!shots.length) continue;
  let worstGreen = 0;
  let worstShot = "";
  let brightest = 0;
  let brightShot = "";
  let lumSum = 0;
  for (const f of shots) {
    const m = measure(path.join(dir, f));
    if (m.greenRatio > worstGreen) {
      worstGreen = m.greenRatio;
      worstShot = f;
    }
    if (m.meanLum > brightest) {
      brightest = m.meanLum;
      brightShot = f;
    }
    lumSum += m.meanLum;
    checked += 1;
  }
  const avgLum = lumSum / shots.length;
  const okGreen = worstGreen <= GREEN_RATIO_MAX;
  const okLum = avgLum <= LUM_MAX;
  if (!okGreen || !okLum) bad += 1;
  console.log(
    `${okGreen && okLum ? "✅" : "⚠"} ${base}\n` +
      `   ${shots.length} 條：最綠 ${(worstGreen * 100).toFixed(2)}%（${worstShot}）` +
      `${okGreen ? "" : " ← 超過門檻"}　平均亮度 ${avgLum.toFixed(3)}（最光 ${brightest.toFixed(3)} ${brightShot}）` +
      `${okLum ? "" : " ← 太光"}`,
  );
}

console.log(`\n共 ${checked} 條片段、${bases.length} 條稿${bad ? `，${bad} 條唔達標` : "，全部達標"}`);
process.exit(bad ? 1 : 0);
