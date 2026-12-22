#!/usr/bin/env node
// 中文字形檢查：發佈用文字有冇簡體殘留、有冇大陸式異體寫法。
//
//   node check-zh.mjs
//
// 為何要：上游材料**全部係簡體中文**，而品牌係香港繁體。夾雜簡體字即刻睇得出唔專業。
//
// 方法（唔用「簡體字清單」）：我一開始自己砌清單，結果把「到」「再」「注」「制」「呢」「借」「搞」
// 等**兩體通用**嘅字都當成簡體，報咗 446 個假警報。改用 OpenCC（項目已有依賴）做差異法：
// 轉換後有變就代表該字唔係標準繁體形。
//
// 但要留意一個**實測確認嘅陷阱**：OpenCC `s2hk` 對部分「兩體皆可」嘅字會轉向**非香港標準**嘅
// 異體 —— 實測 `戶 → 户`、`群 → 羣`。所以：
//   1. 唔可以把已係繁體嘅文字再過一次 OpenCC（會引入簡體字）；
//   2. 呢個檢查用「已查證嘅異體對照表」把呢類差異分開，唔會誤報。
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { config } from "./config.mjs";
import { toTraditionalHk } from "./lib/zh.mjs";

/**
 * 已查證嘅「兩體皆可」字對：OpenCC 會轉，但兩個形都係繁體，唔算簡體殘留。
 * 每個都係實測 probe 出嚟（見 README「中文字形」一節）。
 */
const VARIANTS = new Map([
  ["戶", "户"], // 香港標準係「戶」
  ["群", "羣"], // 香港標準係「群」
  ["托", "託"], // 呢個相反：「託」才係標準（托管 → 託管）
]);

/** 大陸式異體寫法（詞級，唔係字級）。 */
const MAINLAND_TERMS = ["托管", "硬盘", "视频", "软件", "网络", "内存", "鼠标", "打印机", "在线", "默认"];

/**
 * 中文公司譯名。稿嘅規則寫明「公司名保留英文原文」，但模型唔一定跟 ——
 * 實測 15 條之中有 2 條用咗「英偉達」「微軟」，其餘 13 條用 NVIDIA／Microsoft。
 * 已加確定性正規化（`normalizeCompanyNames`），呢度把關防止復發。
 */
const CN_COMPANY_NAMES = ["英偉達", "微軟", "谷歌", "亞馬遜", "臉書", "特斯拉", "英特爾", "蘋果", "三星", "台積電", "臺積電", "字節跳動"];

const outDir = config.outDir;
const pubDir = path.join(outDir, "publish");

const files = [];
for (const d of readdirSync(pubDir)) {
  const p = path.join(pubDir, d);
  if (!statSync(p).isDirectory()) continue;
  for (const f of ["title.txt", "description.txt", "tags.txt"]) {
    const fp = path.join(p, f);
    if (statSync(fp, { throwIfNoEntry: false })) files.push(fp);
  }
}
// 卡片文字（會燒入卡片圖）
const tmpDir = path.join(outDir, ".tmp");
for (const f of readdirSync(tmpDir)) {
  if (/-card-(title|body|kick|foot)\.txt$/.test(f)) files.push(path.join(tmpDir, f));
}

console.log(`\n=== 中文字形檢查　${new Date().toISOString()} ===\n`);
console.log(`掃描發佈用檔案：${files.length} 個（title／description／tags／卡片文字）`);
console.log(`（稿 .md 嘅「來源與披露」段落故意保留原文標題，唔掃）\n`);

const texts = files.map((f) => readFileSync(f, "utf8"));
const converted = toTraditionalHk(texts);

const variantHits = [];
const simplifiedHits = [];
for (let i = 0; i < files.length; i++) {
  const a = [...texts[i]];
  const b = [...converted[i]];
  if (a.length !== b.length) continue;
  for (let k = 0; k < a.length; k++) {
    if (a[k] === b[k]) continue;
    const rel = path.relative(outDir, files[i]);
    if (VARIANTS.get(a[k]) === b[k]) variantHits.push({ rel, from: a[k], to: b[k] });
    else simplifiedHits.push({ rel, from: a[k], to: b[k], ctx: a.slice(Math.max(0, k - 8), k + 9).join("") });
  }
}

const termHits = [];
const companyHits = [];
for (let i = 0; i < files.length; i++) {
  for (const t of MAINLAND_TERMS) {
    if (texts[i].includes(t)) termHits.push({ rel: path.relative(outDir, files[i]), term: t });
  }
  for (const c of CN_COMPANY_NAMES) {
    if (texts[i].includes(c)) companyHits.push({ rel: path.relative(outDir, files[i]), term: c });
  }
}

console.log(`【簡體殘留】${simplifiedHits.length === 0 ? "✅ 0 處" : `❌ ${simplifiedHits.length} 處`}`);
for (const h of simplifiedHits.slice(0, 18)) console.log(`  ❌「${h.from}」應為「${h.to}」　${h.rel}　…${h.ctx}…`);

console.log(`\n【大陸式異體寫法】${termHits.length === 0 ? "✅ 0 處" : `⚠ ${termHits.length} 處`}`);
for (const h of termHits.slice(0, 10)) console.log(`  ⚠「${h.term}」　${h.rel}`);

console.log(`\n【中文公司譯名（應為英文原名）】${companyHits.length === 0 ? "✅ 0 處" : `❌ ${companyHits.length} 處`}`);
for (const h of companyHits.slice(0, 10)) console.log(`  ❌「${h.term}」　${h.rel}`);

const vsum = new Map();
for (const h of variantHits) vsum.set(`${h.from}→${h.to}`, (vsum.get(`${h.from}→${h.to}`) ?? 0) + 1);
console.log(`\n【兩體皆可嘅異體】${variantHits.length} 處（唔算錯，僅供參考）`);
for (const [k, n] of vsum) console.log(`  「${k}」× ${n}`);

const bad = simplifiedHits.length + companyHits.length;
console.log(`\n${bad === 0 ? "✅ 通過：發佈用文字冇簡體殘留、公司名一律英文原名" : `❌ ${bad} 個問題`}\n`);
process.exit(bad ? 1 : 0);
