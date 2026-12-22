#!/usr/bin/env node
// 第 4 環（A）：打包成可直接上載嘅發佈封包。
//
//   node stage4-package.mjs              # 打包 out/video 全部
//   node stage4-package.mjs --limit 1
//   node stage4-package.mjs --base <檔名不含副檔>
//
// 為何要有呢一步：YouTube Data API 對「2020-07-28 之後建立、未通過審核的 API 專案」，
// 用 videos.insert 上載嘅影片會被**鎖為私人**，解除要通過審核（官方文檔明寫）。
// 所以發佈有兩條路：
//   A. 手動上載（今日即可用）—— 本程式打包好一切，你在 YouTube Studio 揀檔案、貼標題說明、設縮圖。
//   B. API 上載（要等審核）—— 見 README；封包內嘅 publish.json 已備好 API 所需欄位。
//
// 產出 out/publish/<base>/：video.mp4、thumbnail.png、title.txt、description.txt、
//                          tags.txt、publish.json
// 另出 out/publish/manifest.json 同 out/publish/CHECKLIST.md（人手核對清單）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const limit = Number(arg("limit", "0"));
const baseArg = arg("base", null);
const only = baseArg ? new Set(baseArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;

const videoDir = path.join(config.outDir, "video");
const publishDir = path.join(config.outDir, "publish");
if (!existsSync(videoDir)) {
  console.log("out/video 空空如也，先跑 stage3-video.mjs。");
  process.exit(0);
}

let bases = readdirSync(videoDir).filter((f) => f.endsWith(".mp4")).map((f) => f.replace(/\.mp4$/, "")).sort();
if (only) bases = bases.filter((b) => only.has(b));
if (limit > 0) bases = bases.slice(0, limit);

function probe(file) {
  const r = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
  return Number((r.stdout || "0").trim()) || 0;
}

mkdirSync(publishDir, { recursive: true });
const manifest = [];
let made = 0;

for (const base of bases) {
  const video = path.join(videoDir, `${base}.mp4`);
  const thumb = path.join(videoDir, `${base}.thumb.png`);
  const descFile = path.join(videoDir, `${base}.description.txt`);
  if (!existsSync(video) || !existsSync(descFile)) {
    console.log(`✖ ${base}：欠 video 或 description，跳過`);
    continue;
  }
  const description = readFileSync(descFile, "utf8").trim();
  const lines = description.split(/\r?\n/);
  const title = lines[0].trim();
  const hashLine = lines.find((l) => l.trim().startsWith("#")) ?? "";
  const tags = hashLine
    .split("#")
    .map((t) => t.trim())
    .filter(Boolean);
  const sourceUrl = (/^原文連結：(.+)$/m.exec(description)?.[1] ?? "").trim();

  const outDirItem = path.join(publishDir, base);
  mkdirSync(outDirItem, { recursive: true });
  copyFileSync(video, path.join(outDirItem, "video.mp4"));
  if (existsSync(thumb)) copyFileSync(thumb, path.join(outDirItem, "thumbnail.png"));
  writeFileSync(path.join(outDirItem, "title.txt"), title + "\n", "utf8");
  writeFileSync(path.join(outDirItem, "description.txt"), description + "\n", "utf8");
  writeFileSync(path.join(outDirItem, "tags.txt"), tags.join(", ") + "\n", "utf8");

  const meta = {
    base,
    title,
    description,
    tags,
    sourceUrl,
    video: "video.mp4",
    thumbnail: existsSync(thumb) ? "thumbnail.png" : null,
    durationSeconds: Number(probe(video).toFixed(2)),
    aspect: "9:16",
    // YouTube videos.insert 的欄位：合成內容披露一律 true（本片旁白為 AI 合成）。
    api: {
      privacyStatus: "private",
      containsSyntheticMedia: true,
      selfDeclaredMadeForKids: false,
      categoryId: "28", // Science & Technology
      defaultLanguage: "zh-HK",
    },
    status: "ready-for-review",
    createdAt: new Date().toISOString(),
  };
  writeFileSync(path.join(outDirItem, "publish.json"), JSON.stringify(meta, null, 2), "utf8");
  manifest.push(meta);
  made += 1;
  console.log(`✅ ${base}`);
  console.log(`   ${meta.durationSeconds} 秒　標題：${title}`);
}

writeFileSync(path.join(publishDir, "manifest.json"), JSON.stringify({ generatedAt: new Date().toISOString(), count: manifest.length, items: manifest }, null, 2), "utf8");

const checklist = [
  "# 人手發佈核對清單",
  "",
  "上載前逐條核對。呢份清單係最後一道防線 —— 我哋嘅稿係 AI 寫嘅，雖然已過自動接地審查，仍要人眼確認。",
  "",
  "## 每條片要核對",
  "",
  "- [ ] **事實**：標題同口播內容有冇同原文矛盾？數字（版本、參數、價格、日期）對唔對？",
  "- [ ] **責任**：有冇把「據報／聲稱」寫成已確定？有冇未經判決就暗示某方有責？",
  "- [ ] **版權**：畫面係自己生成（純文字卡），冇用任何第三方圖片或影片。",
  "- [ ] **披露**：YouTube Studio 上載時，**必須**在「Altered content」一欄選『是』（本片旁白為 AI 合成）。",
  "- [ ] **說明欄**：貼上 `description.txt` 全文，原文連結要有效。",
  "- [ ] **縮圖**：上載 `thumbnail.png`（自訂縮圖需頻道已驗證）。",
  "- [ ] **標題**：`title.txt`，可按需要微調。",
  "",
  "## 上載步驟（每條約 1 分鐘）",
  "",
  "1. 開 YouTube Studio → 建立 → 上載影片 → 揀 `video.mp4`",
  "2. 標題貼 `title.txt`；說明貼 `description.txt`",
  "3. 右上「可見性」選**私人**（先私人後公開，畀自己最後睇一次）",
  "4. 在「Altered content」聲明選『是』",
  "5. 上載 `thumbnail.png` 做自訂縮圖",
  "6. 顯示方式：**Shorts**（直式 ≤3 分鐘會自動歸入 Shorts）",
  "7. 自己播一次，確認字幕同步、發音正常",
  "8. 確認無誤 → 改為**公開**",
  "",
  "## 為何唔係全自動（重要）",
  "",
  "YouTube Data API 官方文檔明寫：2020-07-28 之後建立、**未通過審核**嘅 API 專案，",
  "用 `videos.insert` 上載嘅影片會被**鎖為私人**；要解除就要為 API 專案申請審核。",
  "相關官方頁：[Videos locked as private](https://support.google.com/youtube/answer/7300965)、",
  "[Videos.insert 說明](https://developers.google.com/youtube/v3/docs/videos)。",
  "",
  "所以兩條路：",
  "",
  "| 路線 | 前置 | 體驗 |",
  "|---|---|---|",
  "| **A. 手動上載**（本封包） | 無 | 每條約 1 分鐘，今日即可用 |",
  "| **B. API 上載** | Google Cloud 專案 + OAuth 憑證 + **通過 YouTube API 審核** | 一條命令；審核需時 |",
  "",
].join("\n");
writeFileSync(path.join(publishDir, "CHECKLIST.md"), checklist, "utf8");

console.log(`\n打包 ${made} 條 → ${publishDir}`);
console.log(`   manifest.json、CHECKLIST.md、每條一個子資料夾`);
