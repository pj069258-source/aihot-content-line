#!/usr/bin/env node
// 覆核頁完整性檢查：`out/review.html` 引用嘅每個本機資源都要真實存在。
//
//   node check-review.mjs
//
// 為何要：review.html 係用戶「確認」流程嘅唯一入口。如果佢引用咗唔存在嘅
// 影片／卡片（例如卡片被清走、或者檔名改咗），用戶撳落去只會開唔到 ——
// 而所有自動檢查（⑥ 發佈前檢查、⑦ 字幕 QA）都唔會發現，因為佢哋唔睇呢一頁。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { config } from "./config.mjs";

const outDir = config.outDir;
const page = path.join(outDir, "review.html");
if (!existsSync(page)) {
  console.error("✖ 未有 out/review.html，先跑 node review-page.mjs");
  process.exit(1);
}
const html = readFileSync(page, "utf8");

const refs = [...html.matchAll(/(?:src|href)\s*=\s*"([^"]+)"/g)]
  .map((m) => m[1])
  .filter((u) => u && !/^(https?:|#|data:|mailto:)/i.test(u));
const uniq = [...new Set(refs)];
const missing = uniq.filter((r) => {
  const clean = decodeURI(r.split("?")[0]);
  return !existsSync(path.isAbsolute(clean) ? clean : path.join(outDir, clean));
});

/** 每一條稿都應該有：口播稿、影片、縮圖、卡片、封包。 */
const bases = readdirSync(path.join(outDir, "publish")).filter((f) => !f.includes("."));
const incomplete = [];
for (const b of bases) {
  const need = {
    "口播稿": path.join(outDir, `${b}.md`),
    "口播文字": path.join(outDir, `${b}.txt`),
    "影片": path.join(outDir, "video", `${b}.mp4`),
    "縮圖": path.join(outDir, "video", `${b}.thumb.png`),
    "封包": path.join(outDir, "publish", b, "publish.json"),
  };
  const lack = Object.entries(need).filter(([, p]) => !existsSync(p)).map(([k]) => k);
  const cardDir = path.join(outDir, "card");
  if (!readdirSync(cardDir).some((f) => f.startsWith(b))) lack.push("卡片");
  if (lack.length) incomplete.push(`${b}：欠 ${lack.join("、")}`);
}

console.log(`\n=== 覆核頁完整性　${new Date().toISOString()} ===\n`);
console.log(`頁面引用本機資源：${uniq.length} 個（共 ${refs.length} 處）`);
console.log(`斷鏈：${missing.length} 個`);
missing.slice(0, 20).forEach((m) => console.log(`  ❌ ${m}`));
console.log(`\n已打包條目：${bases.length} 個　唔完整：${incomplete.length} 個`);
incomplete.forEach((x) => console.log(`  ❌ ${x}`));

const bad = missing.length + incomplete.length;
console.log(`\n${bad === 0 ? "✅ 覆核頁完整（連結有效、每條稿都齊料）" : `❌ ${bad} 個問題`}\n`);
process.exit(bad ? 1 : 0);
