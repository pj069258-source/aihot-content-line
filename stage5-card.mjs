#!/usr/bin/env node
// 第 5 環：圖文卡片（小紅書／Instagram／Threads／YouTube 社群貼文）
//
//   node stage5-card.mjs                    # out/ 全部稿
//   node stage5-card.mjs --size 1080x1080   # 1:1（預設 1080x1350，即 4:5）
//   node stage5-card.mjs --limit 2
//   node stage5-card.mjs --base <檔名不含副檔>
//
// 設計取態：卡片內文用 **AIHOT 引擎已寫好的忠實摘要**，唔再叫模型生成任何文字 ——
// 所以呢一環唔會新增幻覺面（第 1 環已有接地審查把關）。來源與 AI 披露由機器直接寫入。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";
import { itemById } from "./lib/aihot.mjs";
import { wrapCjk, wrapBalanced, wrapWidthFor, blockHeight, lineHeight } from "./lib/text.mjs";
import { toTraditionalHk, normalizeCompanyNames } from "./lib/zh.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const limit = Number(arg("limit", "0"));
const baseArg = arg("base", null);
const only = baseArg ? new Set(baseArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
const size = arg("size", "1080x1350");
const [W, H] = size.split("x").map(Number);
if (!W || !H) {
  console.error("--size 格式應為 闊x高，例如 1080x1350");
  process.exit(1);
}

const cardDir = path.join(config.outDir, "card");
const tmpDir = path.join(config.outDir, ".tmp");
mkdirSync(cardDir, { recursive: true });
mkdirSync(tmpDir, { recursive: true });

const fpath = (p) => p.replace(/\\/g, "/").replace(/:/g, "\\:");

let bases = readdirSync(config.outDir)
  .filter((f) => /^\d{4}-\d{2}-\d{2}-.+\.md$/.test(f))
  .map((f) => f.replace(/\.md$/, ""))
  .sort();
if (only) bases = bases.filter((b) => only.has(b));
if (limit > 0) bases = bases.slice(0, limit);
if (!bases.length) {
  console.log("out/ 內冇稿，先跑 stage1-script.mjs。");
  process.exit(0);
}

// 版面（比例按卡片高度縮放，令 1:1 同 4:5 都企理）
const k = H / 1350;
const pad = Math.round(W * 0.085);
const accentW = Math.max(10, Math.round(W * 0.013));
const font = path.join(config.subtitleFontsDir, "msjh.ttc");
const fontBold = path.join(config.subtitleFontsDir, "msjhbd.ttc");

const kickerSize = Math.round(30 * k);
const kickerY = Math.round(80 * k);
const titleSize = Math.round(W * 0.067);
const titleY = Math.round(140 * k);
// 行距用 blockHeight/lineHeight 計（drawtext 的 line_spacing 係加在字型自然行高之上）
const titleSpacing = Math.round(titleSize * 0.10);
const bodySize = Math.round(W * 0.037);
const bodySpacing = Math.round(bodySize * 0.35);
const footerSize = Math.round(25 * k);
const footerY = H - Math.round(120 * k);
const gapAfterTitle = Math.round(52 * k);

let ok = 0;
let failed = 0;

// AIHOT 摘要係簡體；卡片要繁體。先用 OpenCC 批量轉換（確定性，唔經模型）。
// 匯總稿（stage1b）唔對應單一 item，改用 .md 內機器生成嘅「## 摘要」段落。
const raw = new Map();
for (const base of bases) {
  const id = base.replace(/^\d{4}-\d{2}-\d{2}-/, "");
  try {
    const item = await itemById(id);
    raw.set(base, { title: (item.title ?? "").trim(), body: (item.summary ?? item.reason ?? "").trim(), source: item.source?.name ?? null });
  } catch {
    const mdPath = path.join(config.outDir, `${base}.md`);
    if (!existsSync(mdPath)) {
      console.log(`✖ ${base}：既非 AIHOT 條目，又冇 .md，跳過`);
      continue;
    }
    const text = readFileSync(mdPath, "utf8");
    const title = (text.split(/\r?\n/).find((l) => l.startsWith("# ")) ?? "").replace(/^#\s*/, "").trim();
    const summary = ((text.split(/^## 摘要\s*$/m)[1] ?? "").split(/^---/m)[0] ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join("\n");
    const sources = [...text.matchAll(/^- 來源媒體：(.+)$/gm)].map((m) => m[1].trim());
    console.log(`ℹ ${base}：匯總稿，用 .md 內嘅標題同摘要（${sources.length} 個來源）`);
    raw.set(base, { title, body: summary, source: sources.length > 1 ? `${sources.length} 個來源` : sources[0] ?? null });
  }
}

const zhTexts = toTraditionalHk([...raw.values()].map((v) => v.title).concat([...raw.values()].map((v) => v.body)));
const keys = [...raw.keys()];
// 公司名正規化：卡片文字嚟自上游材料，同影片標題／說明欄一定要用同一套名。
// 實測踩過：影片標題已改成 Microsoft／NVIDIA，但卡片仍然係「微軟」「英偉達」—— 同一件事兩個名。
const zhTitle = new Map(keys.map((b, i) => [b, normalizeCompanyNames(zhTexts[i])]));
const zhBody = new Map(keys.map((b, i) => [b, normalizeCompanyNames(zhTexts[keys.length + i])]));

for (const base of bases) {
  const rec = raw.get(base);
  if (!rec) {
    failed += 1;
    continue;
  }
  const title = zhTitle.get(base);
  const body = zhBody.get(base);
  const source = rec.source ?? "見說明欄";

  const titleLines = wrapBalanced(title, wrapWidthFor(W, titleSize, pad));
  const bodyY = titleY + blockHeight(titleLines.length, titleSize, titleSpacing) + gapAfterTitle;
  // 內文按剩餘高度截斷，唔會壓到底部署名
  const bodyPitch = lineHeight(bodySize) + bodySpacing;
  const maxBodyLines = Math.max(2, Math.floor((footerY - bodyY - Math.round(50 * k)) / bodyPitch));
  let bodyLines = wrapCjk(body, wrapWidthFor(W, bodySize, pad));
  if (bodyLines.length > maxBodyLines) {
    bodyLines = bodyLines.slice(0, maxBodyLines);
    bodyLines[bodyLines.length - 1] = bodyLines[bodyLines.length - 1].replace(/[，、。]?$/, "") + "…";
  }

  const tTitle = path.join(tmpDir, `${base}-card-title.txt`);
  const tBody = path.join(tmpDir, `${base}-card-body.txt`);
  const tKick = path.join(tmpDir, `${base}-card-kick.txt`);
  const tFoot = path.join(tmpDir, `${base}-card-foot.txt`);
  writeFileSync(tTitle, titleLines.join("\n"), "utf8");
  writeFileSync(tBody, bodyLines.join("\n"), "utf8");
  writeFileSync(tKick, "AI 行業動態", "utf8");
  writeFileSync(tFoot, wrapCjk(`資料來源：${source}　·　AI 生成內容，事實引自來源`, wrapWidthFor(W, footerSize, pad)).join("\n"), "utf8");

  // 尺寸寫入檔名，令同一條稿可以同時有 4:5 同 1:1 版本而唔會互相覆蓋
  const out = path.join(cardDir, `${base}-${W}x${H}.png`);
  const chain = [
    `drawbox=x=0:y=0:w=${accentW}:h=${H}:color=0x3FB6A8@1.0:t=fill`,
    `drawtext=fontfile='${fpath(fontBold)}':textfile='${fpath(tKick)}':fontcolor=0x3FB6A8:fontsize=${kickerSize}:x=${pad}:y=${kickerY}`,
    `drawtext=fontfile='${fpath(fontBold)}':textfile='${fpath(tTitle)}':fontcolor=white:fontsize=${titleSize}:line_spacing=${titleSpacing}:x=${pad}:y=${titleY}`,
    `drawbox=x=${pad}:y=${bodyY - Math.round(30 * k)}:w=${W - pad * 2}:h=2:color=0x2C3E50@1.0:t=fill`,
    `drawtext=fontfile='${fpath(font)}':textfile='${fpath(tBody)}':fontcolor=0xD6DEE7:fontsize=${bodySize}:line_spacing=${bodySpacing}:x=${pad}:y=${bodyY}`,
    `drawtext=fontfile='${fpath(font)}':textfile='${fpath(tFoot)}':fontcolor=0x8F9FB0:fontsize=${footerSize}:line_spacing=10:x=${pad}:y=${footerY}`,
  ].join(",");

  const r = spawnSync(config.ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=0x0F1A26:s=${W}x${H}`,
    "-vf", chain,
    "-frames:v", "1", out,
  ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

  if (r.status !== 0 || !existsSync(out)) {
    failed += 1;
    console.log(`✖ ${base}`);
    console.log(`   ${(r.stderr || "ffmpeg 失敗").toString().split("\n").slice(-2).join(" ").slice(0, 220)}`);
    continue;
  }
  ok += 1;
  const kb = Math.round(readFileSync(out).length / 1024);
  console.log(`✅ ${base}`);
  console.log(`   ${W}x${H}　${kb} KB　標題 ${titleLines.length} 行／內文 ${bodyLines.length} 行　→ out/card/${base}-${W}x${H}.png`);
}

console.log(`\n完成 ${ok} 條${failed ? `、失敗 ${failed} 條` : ""} → ${cardDir}`);
