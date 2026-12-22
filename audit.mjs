#!/usr/bin/env node
// 接地審查 CLI：對 out/ 內已生成嘅稿重跑一次檢查（唔花 token）。
//
//   node audit.mjs                # 檢查 out/ 全部 .md
//   node audit.mjs --id <id>      # 只檢查一條
//
// 會由檔名取回 article id，再用 /api/site/items/<id> 取回原材料比對。
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { config } from "./config.mjs";
import { itemById } from "./lib/aihot.mjs";
import { auditScript } from "./lib/audit.mjs";

const idArg = (() => {
  const i = process.argv.indexOf("--id");
  return i > -1 ? process.argv[i + 1] : null;
})();

function sections(md) {
  const title = (md.split(/\r?\n/).find((l) => l.startsWith("# ")) ?? "").replace(/^#\s*/, "").trim();
  const after = md.split(/^## 口播稿\s*$/m)[1] ?? "";
  const script = (after.split(/^## 標籤\s*$/m)[0] ?? "").trim();
  return { title, script };
}

const files = readdirSync(config.outDir)
  .filter((f) => f.endsWith(".md"))
  .map((f) => ({ f, m: /^(\d{4}-\d{2}-\d{2})-(.+)\.md$/.exec(f) }))
  .filter((x) => x.m && (!idArg || x.m[2] === idArg));

if (!files.length) {
  console.log("out/ 內冇可檢查嘅稿。");
  process.exit(0);
}

let bad = 0;
let warned = 0;
for (const { f, m } of files) {
  const id = m[2];
  const md = readFileSync(path.join(config.outDir, f), "utf8");
  const { title, script } = sections(md);
  let item;
  try {
    item = await itemById(id);
  } catch (e) {
    console.log(`\n${f}\n  ✖ 取原材料失敗：${String(e.message).slice(0, 120)}`);
    bad += 1;
    continue;
  }
  const r = auditScript(script, title, item);
  const icon = r.errors.length ? "❌" : r.warnings.length ? "⚠️ " : "✅";
  console.log(`\n${icon} ${f}`);
  console.log(`   標題：${title}`);
  if (r.errors.length) {
    bad += 1;
    for (const e of r.errors) console.log(`   ✖ ${e}`);
  }
  if (r.warnings.length) {
    warned += 1;
    for (const w of r.warnings) console.log(`   ⚠ ${w}`);
  }
  if (!r.errors.length && !r.warnings.length) console.log("   數字與專名全部對得上，無禁用詞。");
}

console.log(`\n共 ${files.length} 條：${bad} 條有必須處理嘅問題、${warned} 條需覆核。`);
process.exit(bad ? 1 : 0);
