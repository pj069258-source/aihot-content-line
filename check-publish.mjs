#!/usr/bin/env node
// 發佈前檢查：把平台硬性限制同合規要求變成機械驗證。
//
//   node check-publish.mjs              # 檢查 out/publish 全部
//   node check-publish.mjs --base <檔名>
//
// 為何要呢個：上載係唯一由人手做嘅一步，而超限或漏披露會直接令上載失敗／違規。
// 呢啲條件全部可以事先驗，唔應該等到上載時才發現。
//
// 限制來源（官方）：
//   videos.insert     最大 256GB、MIME video/*        https://developers.google.com/youtube/v3/docs/videos/insert
//   thumbnails.set    最大 50MB、只收 image/jpeg|png  https://developers.google.com/youtube/v3/docs/thumbnails/set
//   標題／說明／標籤字數上限係 YouTube 上載規格（Studio）：100 / 5000 / 500 字元
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const baseArg = arg("base", null);
const only = baseArg ? new Set(baseArg.split(",").map((s) => s.trim())) : null;

const LIMITS = {
  titleChars: 100,
  descriptionChars: 5000,
  tagsChars: 500,
  videoBytes: 256 * 1024 * 1024 * 1024, // API 官方
  thumbBytes: 50 * 1024 * 1024, // API 官方
  shortsSeconds: 180,
};

function probe(file, entries) {
  const r = spawnSync(config.ffprobe, ["-v", "error", ...entries, "-of", "csv=p=0", file], { encoding: "utf8" });
  return (r.stdout || "").trim();
}

const publishDir = path.join(config.outDir, "publish");
let bases = existsSync(publishDir)
  ? readdirSync(publishDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  : [];
if (only) bases = bases.filter((b) => only.has(b));
if (!bases.length) {
  console.log("out/publish 內冇封包。");
  process.exit(0);
}

console.log(`\n=== 發佈前檢查　${new Date().toISOString()} ===`);
let bad = 0;
for (const base of bases) {
  const dir = path.join(publishDir, base);
  const problems = [];
  const warns = [];

  const pj = path.join(dir, "publish.json");
  if (!existsSync(pj)) {
    console.log(`\n❌ ${base}：冇 publish.json`);
    bad += 1;
    continue;
  }
  const j = JSON.parse(readFileSync(pj, "utf8"));

  // 1. 字數限制
  if ((j.title ?? "").length > LIMITS.titleChars) problems.push(`標題 ${j.title.length} 字 > ${LIMITS.titleChars}`);
  if ((j.description ?? "").length > LIMITS.descriptionChars) problems.push(`說明 ${j.description.length} 字 > ${LIMITS.descriptionChars}`);
  const tagsLen = (j.tags ?? []).join(", ").length;
  if (tagsLen > LIMITS.tagsChars) problems.push(`標籤 ${tagsLen} 字 > ${LIMITS.tagsChars}`);

  // 2. 合規：AI 披露同來源連結必須存在
  const desc = j.description ?? "";
  if (!/AI 生成|合成語音|AI 合成/.test(desc)) problems.push("說明欄冇 AI 生成披露");
  if (!/https?:\/\//.test(desc)) problems.push("說明欄冇原文連結");
  if (!/資料來源|來源/.test(desc)) problems.push("說明欄冇標明來源");
  if (j.api?.containsSyntheticMedia !== true) problems.push("publish.json 冇設 containsSyntheticMedia: true");
  if (!j.api?.privacyStatus) problems.push("publish.json 冇設 privacyStatus");
  if (!j.api?.categoryId) problems.push("publish.json 冇設 categoryId");

  // 3. 影片：大小、時長、畫幅（Shorts 要求垂直 ≤3 分鐘）
  const video = path.join(dir, "video.mp4");
  if (!existsSync(video)) problems.push("冇 video.mp4");
  else {
    const size = statSync(video).size;
    if (size > LIMITS.videoBytes) problems.push(`影片 ${(size / 1024 ** 3).toFixed(1)}GB > 256GB`);
    const dur = Number(probe(video, ["-show_entries", "format=duration"]) || 0);
    const [w, h] = (probe(video, ["-select_streams", "v:0", "-show_entries", "stream=width,height"]) || ",").split(",").map(Number);
    if (dur > LIMITS.shortsSeconds) warns.push(`片長 ${dur.toFixed(0)}s > ${LIMITS.shortsSeconds}s（仍可上載，但唔會歸入 Shorts）`);
    if (!(h > w)) warns.push(`畫幅 ${w}x${h} 唔係直式（Shorts 要求垂直）`);
    if (dur === 0) problems.push("影片時長讀唔到（可能檔案損壞）");
  }

  // 4. 縮圖：大小、格式、尺寸
  const thumb = path.join(dir, "thumbnail.png");
  if (!existsSync(thumb)) warns.push("冇 thumbnail.png（用 YouTube 自動抽格）");
  else {
    const size = statSync(thumb).size;
    if (size > LIMITS.thumbBytes) problems.push(`縮圖 ${(size / 1024 ** 2).toFixed(1)}MB > 50MB`);
    const [w, h] = (probe(thumb, ["-select_streams", "v:0", "-show_entries", "stream=width,height"]) || ",").split(",").map(Number);
    if (w !== 1280 || h !== 720) warns.push(`縮圖 ${w}x${h} 唔係 1280x720（YouTube 建議）`);
  }

  // 5. 純文字檔案齊全
  for (const f of ["title.txt", "description.txt", "tags.txt"]) {
    if (!existsSync(path.join(dir, f))) warns.push(`欠 ${f}`);
  }

  const ok = problems.length === 0;
  if (!ok) bad += 1;
  console.log(`\n${ok ? (warns.length ? "⚠️ " : "✅") : "❌"} ${base}`);
  if (ok && !warns.length) console.log("   標題／說明／標籤／影片／縮圖／披露 全部合格");
  for (const p of problems) console.log(`   ✖ ${p}`);
  for (const w of warns) console.log(`   ⚠ ${w}`);
}

console.log(`\n共 ${bases.length} 個封包：${bases.length - bad} 個通過、${bad} 個有問題`);
process.exit(bad ? 1 : 0);
