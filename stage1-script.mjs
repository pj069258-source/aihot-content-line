#!/usr/bin/env node
// 第 1 環：AIHOT 精選 → 90 秒口播稿（一件事件一條稿）
//
//   node stage1-script.mjs                     # 最新 1 條精選
//   node stage1-script.mjs --limit 5            # 最新 5 條（去重後）
//   node stage1-script.mjs --min-score 75       # 只做 75 分以上
//   node stage1-script.mjs --lang zh-Hans       # 簡體輸出（預設 zh-Hant）
//   node stage1-script.mjs --no-dedupe          # 跳過模型歸併（只用 fact 分組）
//   node stage1-script.mjs --dry-run            # 只印輸入材料，唔呼叫模型
//
// 產出：out/<日期>-<id>.md（完整稿）＋ out/<日期>-<id>.txt（純口播文字，供第 2 環配音）
// 來源與披露區塊由機器按 API 資料生成，唔經模型 —— 少一個出錯面。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config, assertReady } from "./config.mjs";
import { selectedItems } from "./lib/aihot.mjs";
import { factMap } from "./lib/facts.mjs";
import { collapseByFact, collapseByModel } from "./lib/dedupe.mjs";
import { auditScript, auditBlock } from "./lib/audit.mjs";
import { normalizeCompanyNames } from "./lib/zh.mjs";
import { chat, llmUsage } from "./lib/llm.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const LANG_NAME = { "zh-Hant": "繁體中文（香港用語）", "zh-Hans": "简体中文" };
const lang = arg("lang", "zh-Hant");
if (!LANG_NAME[lang]) {
  console.error("--lang 只支援 zh-Hant 或 zh-Hans");
  process.exit(1);
}
const limit = Number(arg("limit", "1"));
const windowArg = arg("window", "7d");
const minScore = Number(arg("min-score", "0"));
const dryRun = flag("dry-run");
const noDedupe = flag("no-dedupe");
const skipExisting = flag("skip-existing");
/** 已經有 .md、唔需要重新生成但要交落下游嘅條目 id。 */
const haveMdIds = new Set();

/**
 * 目標字數由「目標秒數 × 實測語速」換算，唔靠估算。
 * 生成之後會機械驗證，唔符合就要求模型修改（最多兩次）——
 * 實測發現單靠 prompt 寫「硬性要求」並不足夠（模型曾交出 412 字／85 秒）。
 */
const TARGET_CHARS = Math.round((config.tts.targetSeconds / 60) * config.tts.charsPerMinute);
const MIN_CHARS = Math.round(TARGET_CHARS * 0.88);
const MAX_CHARS = Math.round(TARGET_CHARS * 1.12);

const SYSTEM = `你是短視頻口播稿撰稿人，為一個講 AI 行業動態的頻道寫稿。

觀眾：AI 行業從業者與開發者，以及關心科技的一般觀眾。他們已經知道基本名詞，唔需要由零解釋。

任務：把提供的一則新聞，寫成 ${config.tts.targetSeconds} 秒嘅口播稿。

長度係硬性要求：**正文 ${MIN_CHARS}–${MAX_CHARS} 個中文字（唔計標點）**。寫完自己數一次：超出就刪；不足就補一層材料支持得住嘅影響或背景，但唔准新增事實、唔准用重複講法湊字數。分 4–6 段，每段 1–3 句。

硬性規則（違反即為不合格）：
1. 事實只能來自提供的材料。具體數字、版本號、價格、參數量、評測分數、機構名、人名、日期，一律不得新增、換算或改寫。材料冇寫嘅就唔准寫。
2. 唔可以照抄摘要句子，要變成你自己嘅講法。
3. 可以加一層解讀（影響、對比、背景），但必須用「呢個意味住」「值得留意嘅係」這類講法同事實分開，而且唔可以推論出材料支持唔到嘅結論。
4. 必須講出來源，例如「根據 Latent Space 嘅報導」。
5. 唔准用：震驚、重磅、顛覆、革命性、劃時代、炸裂、必看、不容錯過、史上最強、重新定義。
6. 唔准講「我實測過」「我採訪過」「我睇過原文」。
7. 第一句必須在 3 秒內講清楚發生咗咩事，唔准用「今日我哋嚟講」「大家好」開場。
8. 唔准用「首先／其次／最後」機械分段；要像一個人講話，短句為主，方便配音斷句。
9. 全文用${LANG_NAME[lang]}。公司名、模型名、產品名、技術縮寫（如 GPT、Claude、MCP、MoE）保留英文原文。
10. 唔准同「同類產品」「佢哋過往做法」「其他公司」作比較或講「節奏一致／路線接近」，除非材料明確寫咗。材料只講一件事，你就只講呢件事。
11. 技術名詞（例如 MoE、稀疏架構）只有在材料明確講到，或者係該數字嘅定義性推論時才可以用；其他情況一律唔講。

只輸出以下格式，唔要任何額外解釋或 Markdown 標題：
TITLE: <YouTube 標題，60 字內，要有具體主體＋動作，唔用問句或感嘆號>
SCRIPT:
<口播稿正文，分段，每段之間空一行>
TAGS: <5–8 個標籤，逗號分隔>`;

function material(item) {
  return [
    `來源媒體：${item.source?.name ?? "未知"}`,
    `發佈時間：${item.publishedAt ?? "未知"}`,
    `AIHOT 分類：${item.category ?? "未分類"}`,
    `AIHOT 評分：${item.score ?? "無"}`,
    `中文標題：${item.title}`,
    `原文標題：${item.originalTitle ?? "（無）"}`,
    `摘要：${item.summary ?? "（無）"}`,
    `推薦理由：${item.reason ?? "（無）"}`,
    `原文連結：${item.links?.original ?? "（無）"}`,
  ].join("\n");
}

function parse(out) {
  // 注意：唔可以用 /(?=^TAGS:|$)/m —— m 模式下 $ 係「行尾」，會令懶惰匹配停喺第一行。
  const text = out.replace(/\r\n/g, "\n");
  const title = (/^TITLE:\s*(.+)$/m.exec(text)?.[1] ?? "").trim() || "(模型未給標題)";
  const tags = (/^TAGS:\s*(.+)$/m.exec(text)?.[1] ?? "").trim();
  let script = text.trim();
  const si = text.search(/^SCRIPT:\s*$/m);
  if (si >= 0) {
    const after = text.slice(si).replace(/^SCRIPT:\s*/, "");
    const ti = after.search(/^TAGS:/m);
    script = (ti >= 0 ? after.slice(0, ti) : after).trim();
  }
  return { title, script, tags };
}

const charCount = (s) => s.replace(/\s/g, "").length;

/**
 * 機械驗證長度；唔合格就要模型修改，最多兩次。
 * 只改長度、唔准新增事實 —— 修改後仍然會經接地審查（auditScript）。
 */
async function fitLength(script, item, attempt = 0) {
  const n = charCount(script);
  if (n >= MIN_CHARS && n <= MAX_CHARS) return { script, chars: n, rounds: attempt };
  if (attempt >= 2) return { script, chars: n, rounds: attempt, gaveUp: true };
  const ask =
    n > MAX_CHARS
      ? `現稿 ${n} 字，超出 ${MAX_CHARS} 字上限。請刪減到 ${MIN_CHARS}–${MAX_CHARS} 字：刪去重複講法、次要細節同鋪陳，必須保留所有事實數字、專名同來源標明。唔准新增任何事實。`
      : `現稿 ${n} 字，不足 ${MIN_CHARS} 字下限。請補充到 ${MIN_CHARS}–${MAX_CHARS} 字：加一層材料支持得住嘅影響或背景。唔准新增任何事實。`;
  console.log(`    ↻ 長度 ${n} 字不在 ${MIN_CHARS}–${MAX_CHARS} 範圍，要求修改（第 ${attempt + 1} 次）`);
  const r = await chat({
    system: SYSTEM,
    user: `${material(item)}\n\n【現稿】\n${script}\n\n【修改要求】${ask}\n\n只輸出修改後嘅口播稿正文：分段、每段之間空一行。唔要 TITLE、唔要 TAGS、唔要任何解釋。`,
    maxTokens: 900,
  });
  return fitLength(r.content.trim(), item, attempt + 1);
}

/** 純口播文字：去掉 Markdown 痕跡，供 TTS 用。 */function narration(script) {
  return script.replace(/[*_`>#]/g, "").replace(/\n{2,}/g, "\n").trim();
}

function stamp(iso) {
  const d = iso ? new Date(iso) : new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function pick() {
  // --item：直接指定要重做嘅條目（逗號分隔 article id），繞過評分排序同去重。
  // 用途：某條稿嘅 .md 由舊版程式生成、缺接地審查記錄時，單獨重生成。
  const itemArg = arg("item", null);
  if (itemArg) {
    const ids = new Set(itemArg.split(",").map((s) => s.trim()).filter(Boolean));
    const all = await selectedItems({ limit: 50, window: windowArg });
    const chosen = all.filter((i) => ids.has(i.id));
    const missing = [...ids].filter((id) => !chosen.some((i) => i.id === id));
    if (missing.length) console.log(`⚠ 以下 id 不在精選內，已略過：${missing.join(", ")}`);
    console.log(`指定 ${ids.size} 條，命中 ${chosen.length} 條`);
    return chosen;
  }

  const raw = await selectedItems({ limit: Math.max(limit * 4, 15), window: windowArg });
  let candidates = raw.filter((i) => (i.score ?? 0) >= minScore);
  console.log(`精選候選 ${raw.length} 條，符合分數門檻 ${candidates.length} 條`);

  let fm = new Map();
  try {
    fm = factMap();
  } catch (e) {
    console.log(`  [fact] 讀取分組失敗，只用模型歸併：${String(e.message).slice(0, 120)}`);
  }
  candidates = collapseByFact(candidates, fm);
  if (!noDedupe && !dryRun) candidates = await collapseByModel(candidates);
  else if (dryRun) console.log("  [model] dry-run：跳過模型歸併");
  candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (skipExisting) {
    // 三態判斷（唔可以只睇 .md 就算完成 —— 實測見過有 .md 但未跑下游嘅情況）：
    //   已打包        → 完全完成，排除
    //   有 .md 冇打包 → 唔重生成（慳 token），但要交落下游補做
    //   兩者皆無      → 正常生成
    const done = [];
    const carry = [];
    const fresh = [];
    for (const i of candidates) {
      const base = `${stamp(i.discoveredAt)}-${i.id}`;
      if (existsSync(path.join(config.outDir, "publish", base, "publish.json"))) done.push(base);
      else if (existsSync(path.join(config.outDir, `${base}.md`))) {
        carry.push(i);
        haveMdIds.add(i.id);
      } else fresh.push(i);
    }
    candidates = [...fresh, ...carry];
    console.log(
      `--skip-existing：已完成 ${done.length} 條、待補下游 ${carry.length} 條、需新生成 ${fresh.length} 條`,
    );
  }

  console.log(`去重後 ${candidates.length} 件事件`);
  return candidates.slice(0, limit);
}

/**
 * 記帳：整個行程（含模型歸併那一次呼叫）的用量，寫入 out/usage.json 供成本追蹤。
 * 空跑（冇新稿）都要記 —— 模型歸併本身已經花咗 token，
 * 唔記就會低報成本（實測踩過：空跑時用量一直顯示舊數字）。
 */
function recordUsage(scripts) {
  if (llmUsage.calls === 0) return;
  const usageFile = path.join(config.outDir, "usage.json");
  let usage = { runs: [] };
  try {
    usage = JSON.parse(readFileSync(usageFile, "utf8"));
    if (!Array.isArray(usage.runs)) usage = { runs: [] };
  } catch {
    usage = { runs: [] };
  }
  usage.runs.push({
    at: new Date().toISOString(),
    model: config.llm.model,
    scripts,
    calls: llmUsage.calls,
    inputTokens: llmUsage.inputTokens,
    outputTokens: llmUsage.outputTokens,
  });
  usage.totals = usage.runs.reduce(
    (a, r) => ({ calls: a.calls + (r.calls ?? 0), inputTokens: a.inputTokens + (r.inputTokens ?? 0), outputTokens: a.outputTokens + (r.outputTokens ?? 0) }),
    { calls: 0, inputTokens: 0, outputTokens: 0 },
  );
  writeFileSync(usageFile, JSON.stringify(usage, null, 2), "utf8");
  console.log(`累計：${usage.totals.calls} 次呼叫、輸入 ${usage.totals.inputTokens}、輸出 ${usage.totals.outputTokens} token`);
}

async function main() {
  assertReady();
  const items = await pick();
  if (!items.length) {
    console.log("冇符合條件嘅精選條目（可能仲在處理中，或 window 內未有精選）。");
    // 唔寫 last-run.json：冇改動檔案，make.mjs 就唔會誤讀上一次嘅舊清單。
    if (!dryRun) recordUsage(0);
    return;
  }

  mkdirSync(path.join(config.outDir, ".tmp"), { recursive: true });
  let tokens = { in: 0, out: 0 };
  const produced = new Set();

  for (const item of items) {
    console.log(`\n=== [${item.score ?? "-"}] ${item.title}  ← ${item.source?.name ?? "?"}`);
    if (dryRun) {
      console.log(material(item));
      continue;
    }
    // 已有 .md：唔花 token 重寫，但要列入清單，等下游（配音／影片／卡片／封包）補做
    const existingBase = `${stamp(item.discoveredAt)}-${item.id}`;
    if (haveMdIds.has(item.id)) {
      console.log(`   ⏭ 已有 ${existingBase}.md，唔重生成；交落下游補做`);
      produced.add(existingBase);
      continue;
    }
    const r = await chat({ system: SYSTEM, user: material(item), maxTokens: 900 });
    if (r.usage) {
      tokens.in += r.usage.prompt_tokens ?? 0;
      tokens.out += r.usage.completion_tokens ?? 0;
    }
    const parsed = parse(r.content);
    // 公司名正規化：稿嘅規則寫明「保留英文原文」，但模型唔一定跟 ——
    // 實測 15 條之中有 2 條用咗「英偉達」「微軟」，其餘 13 條用 NVIDIA／Microsoft。
    // 用確定性對照收口，唔靠模型自律。喺接地審查之前做，令審查睇到嘅係最終文字。
    const title = normalizeCompanyNames(parsed.title);
    const tags = normalizeCompanyNames(parsed.tags);
    const fit = await fitLength(normalizeCompanyNames(parsed.script), item);
    const script = fit.script;
    const a = auditScript(script, title, item);
    const base = `${stamp(item.discoveredAt)}-${item.id}`;

    const md = [
      `# ${title}`,
      "",
      `> 生成於 ${new Date().toISOString()} ｜ 模型 ${r.model} ｜ 語言 ${lang} ｜ 目標 ${config.tts.targetSeconds} 秒`,
      "",
      "## 口播稿",
      "",
      script,
      "",
      "## 標籤",
      "",
      tags || "（無）",
      "",
      "---",
      "",
      auditBlock(a),
      "## 來源與披露（機器生成，唔經模型）",
      "",
      `- 來源媒體：${item.source?.name ?? "未知"}`,
      `- 原文連結：${item.links?.original ?? "（無）"}`,
      `- 自架站內頁：${item.links?.aihot ?? "（無）"}`,
      `- 原始標題：${item.originalTitle ?? "（無）"}`,
      `- AIHOT 分類／評分：${item.category ?? "-"} / ${item.score ?? "-"}`,
      `- 入選理由（AIHOT 引擎）：${item.reason ?? "（無）"}`,
      "",
      "### 生成式 AI 披露",
      "",
      "本片腳本由 AI 生成，旁白為合成語音。事實陳述引自上述來源；觀點與解讀部分為本頻道分析，不代表原媒體立場。",
      "",
    ].join("\n");

    writeFileSync(path.join(config.outDir, `${base}.md`), md, "utf8");
    writeFileSync(path.join(config.outDir, `${base}.txt`), narration(script) + "\n", "utf8");
    produced.add(base);
    const n = narration(script).replace(/\s/g, "").length;
    const warn = fit.gaveUp ? "  ⚠ 長度仍不達標" : fit.rounds ? `  （已修正 ${fit.rounds} 次）` : "";
    console.log(`    → ${base}.md / .txt  （口播 ${n} 字${warn}）`);
    if (a.errors.length) for (const e of a.errors) console.log(`    ✖ 接地審查：${e}`);
    if (a.warnings.length) for (const w of a.warnings) console.log(`    ⚠ 接地審查：${w}`);
    if (!a.errors.length && !a.warnings.length) console.log("    ✅ 接地審查通過");
    console.log(`    標題：${title}`);
  }

  if (!dryRun) {
    console.log(`\nToken 用量：輸入 ${tokens.in}、輸出 ${tokens.out}`);
    console.log(`輸出目錄：${config.outDir}`);

    // 記帳：整個行程（含去重那一次呼叫）的用量，寫入 out/usage.json 供成本追蹤
    recordUsage(items.length);

    // 本次產出的清單：其餘階段只做清單上嘅稿，避免各自 readdir 揀到唔同嘅集合
    writeFileSync(
      path.join(config.outDir, ".tmp", "last-run.json"),
      JSON.stringify({ at: new Date().toISOString(), bases: [...produced] }, null, 2),
      "utf8",
    );
  }
}

await main();
