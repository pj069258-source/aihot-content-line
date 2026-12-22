#!/usr/bin/env node
// 檢查：虛擬主播片（口型活動 ＋ 身份一致性 ＋ 逐段完整性 ＋ 光線穩定）
//
//   node check-presenter.mjs --video assets/presenter/full-<base>.mp4 \
//                            --control assets/presenter/motion-flf-832x1216.mp4
//
// 全部量度都抽去 `lib/presenter-check.mjs`，同 `gen-presenter-full.mjs`
// 生成時用嘅驗證**共用同一套**。兩邊各自寫一套就會出現
// 「生成時過關、事後檢查唔過」呢類唔一致。
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { config } from "./config.mjs";
import { AW, AH, corr, mean, mouthMotion, readGray, sampleGray, sdMap, validateChunk, probeDuration } from "./lib/presenter-check.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}

const videoArg = arg("video", null);
const presenterDir = path.join(import.meta.dirname, "assets", "presenter");
/**
 * 冇指定 --video 就自動搵最新一條主播片。
 * 為何要自動：`verify-all.mjs` 係無參數執行所有檢查嘅，唔可以要求佢傳路徑。
 */
let video = videoArg;
if (!video) {
  if (!existsSync(presenterDir)) {
    console.log("未有任何虛擬主播片（assets/presenter 唔存在）—— 呢一層仲未開始用，檢查略過。");
    process.exit(0);
  }
  const fulls = readdirSync(presenterDir)
    .filter((f) => /^full-.*\.mp4$/.test(f) && !f.includes("silent"))
    .map((f) => ({ f, t: statSync(path.join(presenterDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  if (!fulls.length) {
    console.log("assets/presenter 內冇 full-*.mp4 —— 略過。");
    process.exit(0);
  }
  video = path.join(presenterDir, fulls[0].f);
  console.log(`（未指定 --video，自動檢查最新一條：${fulls[0].f}）`);
}
if (!existsSync(video)) {
  console.error(`搵唔到影片：${video}`);
  process.exit(1);
}
const control = arg("control", path.join(presenterDir, "motion-flf-832x1216.mp4"));
const ref = arg("ref", path.join(presenterDir, "presenter.png"));
const SAMPLES = Number(arg("samples", "10"));

const dur = probeDuration(config.ffprobe, video);
console.log(`虛擬主播檢查：${path.basename(video)}`);
console.log(`  ${dur.toFixed(2)} 秒　分析 ${AW}x${AH}　抽 ${SAMPLES} 格\n`);
let fail = 0;

const T = sampleGray(config.ffmpeg, video, SAMPLES, dur);
if (T.length < 3) {
  console.error("✖ 抽唔到足夠格數");
  process.exit(1);
}

// ── 1. 口型活動（同靜態版對照）────────────────────────────────────────────────
console.log("── 1. 口型活動");
if (!control || !existsSync(control)) {
  console.log("   （冇提供 --control，略過。要判斷口型一定要有對照組。）");
} else {
  const C = sampleGray(config.ffmpeg, control, SAMPLES, probeDuration(config.ffprobe, control));
  const sdT = sdMap(T);
  const sdC = sdMap(C);
  /**
   * 逐像素「講嘢版 ÷ 靜態版」倍數。分母設下限 0.6 係為咗避免靜態版某啲像素
   * 標準差近 0 而令倍數爆到無限大（實測見過 117×，睇落誇張但其實合理）。
   */
  const ratio = sdT.map((s, i) => s / Math.max(sdC[i], 0.6));
  const sorted = [...ratio].sort((a, b) => b - a);
  const hotFrac = ratio.filter((r) => r >= 2.5).length / ratio.length;
  const topMean = mean(sorted.slice(0, Math.max(1, Math.floor(ratio.length * 0.02))));
  let bestI = 0;
  for (let i = 1; i < ratio.length; i++) if (ratio[i] > ratio[bestI]) bestI = i;

  console.log(`   靜態版平均標準差 ${mean(sdC).toFixed(2)}　講嘢版 ${mean(sdT).toFixed(2)}`);
  console.log(`   最強活動點倍數 ${ratio[bestI].toFixed(2)}×（約 ${Math.round(((bestI % AW) / AW) * 100)}% 闊、${Math.round((Math.floor(bestI / AW) / AH) * 100)}% 高）`);
  console.log(`   最活躍 2% 像素平均倍數 ${topMean.toFixed(2)}×　倍數 ≥2.5 嘅像素佔比 ${(hotFrac * 100).toFixed(1)}%`);
  const ok = topMean >= 2.0 && hotFrac >= 0.01;
  if (!ok) fail += 1;
  console.log(ok ? "   ✅ 存在「只有講嘢時才動」嘅局部區域 —— 符合對口型特徵" : "   ✖ 講嘢版同靜態版差異唔夠 —— 口型可能冇跟音頻");
}

// ── 2. 身份一致性（同凍結肖像比較）──────────────────────────────────────────
console.log("\n── 2. 身份一致性");
const refPx = existsSync(ref) ? readGray(config.ffmpeg, ref) : null;
if (!refPx) {
  console.log(`   （讀唔到參考肖像 ${ref}，略過）`);
} else {
  const cs = T.map((f) => corr(Array.from(refPx), Array.from(f.px)));
  const minC = Math.min(...cs);
  console.log(`   同凍結肖像相關性：第一格 ${cs[0].toFixed(4)}　最後一格 ${cs[cs.length - 1].toFixed(4)}　平均 ${mean(cs).toFixed(4)}　最低 ${minC.toFixed(4)}`);
  const drop = cs[0] - minC;
  if (drop < 0.15) console.log("   ✅ 全段穩定，冇身份漂移跡象");
  else if (drop < 0.35) console.log("   ⚠ 有明顯變化（表情／頭部轉動屬正常範圍），建議用 --chunks 睇邊一段");
  else {
    fail += 1;
    console.log("   ✖ 相關性大幅下跌 —— 懷疑身份漂移");
  }
}

// ── 3. 光線穩定 ────────────────────────────────────────────────────────────
console.log("\n── 3. 光線穩定");
const lums = T.map((f) => mean(Array.from(f.px)));
const lmin = Math.min(...lums);
const lmax = Math.max(...lums);
console.log(`   幀平均亮度 ${lmin.toFixed(1)} ～ ${lmax.toFixed(1)}／255（差 ${(lmax - lmin).toFixed(1)}）`);
if (lmax - lmin >= 25) fail += 1;
console.log(`   ${lmax - lmin < 25 ? "✅ 穩定" : "✖ 有明顯起伏（懷疑場景突變）"}`);

// ── 4. 逐段完整性（只喺 --chunks 目錄存在時做）────────────────────────────────
const chunkDir = path.join(import.meta.dirname, "assets", "presenter", "chunks");
if (existsSync(chunkDir)) {
  const tag = path.basename(video).replace(/^full-/, "").replace(/-silent\.mp4$|\.mp4$/, "");
  const all = (await import("node:fs")).readdirSync(chunkDir).filter((f) => f.startsWith(tag) && f.endsWith(".mp4"));
  /**
   * `.rejected-*` 係**故意保留嘅失敗片段**（診斷用），唔可以計入成敗。
   * 實測踩過：唔排除就會令本檢查永遠失敗 —— 明明係「保留證據」嘅設計，
   * 卻變成「永遠見紅」，最後逼人調鬆門檻，反而失去保護作用。
   */
  const chunks = all.filter((f) => !f.includes(".rejected-")).sort();
  const rejected = all.length - chunks.length;
  if (chunks.length) {
    console.log(`\n── 4. 逐段完整性（${chunks.length} 段）`);
    for (const f of chunks) {
      const v = validateChunk(config.ffmpeg, config.ffprobe, path.join(chunkDir, f));
      if (!v.ok) fail += 1;
      console.log(`   ${v.ok ? "✅" : "✖"} ${f}　亮度跨度 ${v.lumSpread.toFixed(1)}　同首格最低相關性 ${v.minCorrToFirst.toFixed(4)}`);
    }
    if (rejected) console.log(`   （另有 ${rejected} 段已否決片段保留作診斷，唔計入成敗）`);
  }
}

// ── 5. 口部動作凍結（用戶回報「斷斷續續」之後補上嘅關卡）───────────────────────
console.log("\n── 5. 口部動作連續性");
const mm = mouthMotion(config.ffmpeg, config.ffprobe, video, { duration: dur });
if (!mm) {
  console.log("   ⚠ 量唔到口部動作（抽唔到足夠格數）");
  fail += 1;
} else {
  const frozen = mm.frozen;
  const worst = mm.seconds.reduce((a, b) => (b.longestFreeze > a.longestFreeze ? b : a), mm.seconds[0]);
  const avgMean = mean(mm.seconds.map((s) => s.mean));
  console.log(`   全片平均口部動作 ${avgMean.toFixed(1)}／255　最長凍結 ${worst.longestFreeze} 格（t=${worst.t}s）`);
  if (frozen.length) {
    fail += 1;
    console.log(`   ✖ 有 ${frozen.length} 秒出現 ≥15 格（0.63 秒）凍結 —— 聽落會「斷斷續續」：`);
    console.log(`      ${frozen.slice(0, 8).map((s) => `t=${s.t}s(${s.longestFreeze}格)`).join("、")}${frozen.length > 8 ? " …" : ""}`);
  } else {
    console.log("   ✅ 冇明顯凍結");
  }
}

console.log(`\n檔案 ${(statSync(video).size / 1024 / 1024).toFixed(2)} MB　${fail ? `✖ ${fail} 項唔通過` : "✅ 全部通過"}`);process.exit(fail ? 1 : 0);
