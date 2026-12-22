#!/usr/bin/env node
// 匯總稿：多條精選 → 一條「今日／本週 AI 快訊」口播稿
//
//   node stage1b-roundup.mjs                  # 24 小時精選，預設 5 條、90 秒
//   node stage1b-roundup.mjs --items 4 --seconds 60
//   node stage1b-roundup.mjs --window 7d      # 強制用 7 日窗口
//
// 為何要有呢個格式：日報／週報／月報係 AIHOT 上游嘅核心產出，而「今日有幾件事」
// 亦係新聞頻道最自然嘅一種片。單條稿（stage1-script.mjs）做深度，匯總稿做廣度。
//
// 上游報告一出刊就會用真日報；未出刊時用窗口內最高分嘅精選。
// 為免標題誤導，24 小時窗口不足 3 條時會改用 7 日窗口，標題亦由「今日」改為「本週」。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config, assertReady } from "./config.mjs";
import { selectedItems, latestDaily, dailyItems, usableMaterial, beijingDateOf, materialDateOf } from "./lib/aihot.mjs";
import { auditScript, auditBlock } from "./lib/audit.mjs";
import { normalizeCompanyNames } from "./lib/zh.mjs";
import { chat, llmUsage } from "./lib/llm.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}

const wantItems = Math.max(2, Number(arg("items", "5")));
const targetSeconds = Number(arg("seconds", String(config.tts.targetSeconds + 30)));
const forcedWindow = arg("window", null);
// --skip-existing：已經有稿而且已打包就唔重生成。
// 為何要有：make.mjs 每日跑一次，冇呢個判斷就會日日覆寫同一條已覆核嘅匯總稿，同時白花 token。
const skipExisting = process.argv.includes("--skip-existing");

const TARGET_CHARS = Math.round(((targetSeconds / 60) * config.tts.charsPerMinute));
const MIN_CHARS = Math.round(TARGET_CHARS * 0.85);
const MAX_CHARS = Math.round(TARGET_CHARS * 1.15);
const charCount = (s) => s.replace(/\s/g, "").length;

const SYSTEM = `你係短視頻口播稿撰稿人，為「AI 快訊」頻道寫一條${targetSeconds}秒嘅行業匯總。

觀眾：AI 行業從業者與開發者，以及關心科技的一般觀眾。

任務：把提供的多則新聞，寫成一段匯總口播稿。

結構：
1. 開場一句（3 秒內講清楚「今日／本週 AI 圈有幾件事值得留意」，唔准用「大家好」「今日我哋嚟講」）。
2. 每則新聞一段，每段 2–3 句：講清楚邊個做咗咩、關鍵數字，並**點名來源**（例如「根據 The Verge 報道」）。
3. 收尾一句，講整體觀察，唔准預測未來或講材料冇嘅事。

硬性規則（違反即為不合格）：
1. 事實只能來自提供的材料。每則只可以用佢自己嗰段材料嘅內容，唔准把唔同新聞嘅事實混合。
2. 具體數字、版本號、價格、參數量、機構名、人名一律不得新增、換算或改寫。
3. 可以加一句解讀，但必須同事實分開講，而且唔可以推論出材料支持唔到嘅結論。
4. 唔准用：震驚、重磅、顛覆、革命性、劃時代、炸裂、必看、不容錯過、史上最強、重新定義。
5. 唔准講「我實測過」「我採訪過」。
6. 全文用繁體中文（香港用語）。公司名、模型名、產品名、技術縮寫保留英文原文。
7. 長度係硬性要求：正文 ${MIN_CHARS}–${MAX_CHARS} 個中文字（唔計標點）。分段落，每段之間空一行。

只輸出以下格式，唔要任何額外解釋：
TITLE: <標題，60 字內，要有具體主體，唔用問句或感嘆號>
SCRIPT:
<口播稿正文>
TAGS: <5–8 個標籤，逗號分隔>`;

function material(items, scopeLabel) {
  return [
    `【時間範圍】${scopeLabel}`,
    "",
    ...items.map((it, i) =>
      [
        `── 第 ${i + 1} 則 ──`,
        `來源媒體：${it.source?.name ?? "未知"}`,
        `標題：${it.title}`,
        `原文標題：${it.originalTitle ?? "（無）"}`,
        `摘要：${it.summary ?? "（無）"}`,
        `推薦理由：${it.reason ?? "（無）"}`,
        `原文連結：${it.links?.original ?? "（無）"}`,
      ].join("\n"),
    ),
  ].join("\n");
}

function parse(out) {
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

async function fitLength(script, mat, attempt = 0) {
  const n = charCount(script);
  if (n >= MIN_CHARS && n <= MAX_CHARS) return { script, chars: n, rounds: attempt };
  if (attempt >= 2) return { script, chars: n, rounds: attempt, gaveUp: true };
  const ask =
    n > MAX_CHARS
      ? `現稿 ${n} 字，超出 ${MAX_CHARS} 字上限。刪減到 ${MIN_CHARS}–${MAX_CHARS} 字：每則只留一個最關鍵嘅事實同來源。唔准新增事實。`
      : `現稿 ${n} 字，不足 ${MIN_CHARS} 字下限。補充到 ${MIN_CHARS}–${MAX_CHARS} 字：可由各則材料補一層影響或背景。唔准新增事實。`;
  console.log(`    ↻ 長度 ${n} 字不在範圍，要求修改（第 ${attempt + 1} 次）`);
  const r = await chat({
    system: SYSTEM,
    user: `${mat}\n\n【現稿】\n${script}\n\n【修改要求】${ask}\n\n只輸出修改後嘅口播稿正文，分段、每段之間空一行。唔要 TITLE、TAGS 或解釋。`,
    maxTokens: 1600,
  });
  return fitLength(r.content.trim(), mat, attempt + 1);
}

async function main() {
  assertReady();

  let items = [];
  let window = forcedWindow ?? "auto";
  let scopeLabel = "今日";
  let origin = "";
  // 日報自己嘅期號。用佢做檔名，令 `2026-10-08-roundup` 明確對應 `daily:2026-10-08`，
  // 而唔係用「跑嗰刻嘅 UTC 日期」（跨咗北京 08:00 邊界就會對錯日）。
  let dailyDate = null;

  // 1) 優先：上游真實日報（引擎已出刊就用它 —— 佢已經做過重要性排序同編排）
  if (!forcedWindow) {
    const daily = await latestDaily();
    const fromDaily = dailyItems(daily);
    if (fromDaily.length >= 2) {
      items = fromDaily;
      scopeLabel = "今日";
      dailyDate = daily.report?.date ?? null;
      origin = `上游日報 ${dailyDate ?? ""}`.trim();
      console.log(`用上游真實日報（${dailyDate ?? "?"}）：攤平 ${fromDaily.length} 條`);
    } else {
      console.log("上游日報未出刊（或唔夠條目），改用窗口內精選");
    }
  }

  // 2) 否則：窗口內最高分嘅精選。24 小時太少時改用 7 日，並改稱「本週」（唔可以拿舊新聞當今日）
  if (!items.length) {
    window = forcedWindow ?? "24h";
    items = await selectedItems({ limit: wantItems, window });
    scopeLabel = window === "24h" ? "今日" : "本週";
    origin = `精選（窗口 ${window}）`;
    if (!forcedWindow && items.length < 3) {
      const wide = await selectedItems({ limit: wantItems, window: "7d" });
      if (wide.length > items.length) {
        console.log(`24 小時窗口只有 ${items.length} 條，改用 7 日窗口（${wide.length} 條）`);
        items = wide;
        window = "7d";
        scopeLabel = "本週";
        origin = "精選（窗口 7d）";
      }
    }
  }

  if (items.length < 2) {
    console.log(`精選不足（${items.length} 條），唔夠做匯總稿。`);
    return;
  }
  // 落 slice 之前先濾走「有標題冇摘要」嘅條目（日報快訊就係咁）——
  // 用裸標題寫口播稿會逼模型填充，容易出幻覺。
  const beforeFilter = items.length;
  items = usableMaterial(items);
  if (items.length < beforeFilter) console.log(`   （略過 ${beforeFilter - items.length} 條冇摘要嘅條目，唔用裸標題寫稿）`);
  items = items.slice(0, wantItems);
  console.log(`材料：${items.length} 則（${origin}，目標 ${targetSeconds} 秒 ≈ ${TARGET_CHARS} 字）`);
  for (const it of items) console.log(`  [${it.score ?? "-"}] ${(it.title ?? "").slice(0, 40)}  ← ${it.source?.name ?? "?"}`);

  // 基準日期：優先用日報自己嘅期號（令檔名對得上佢所匯總嘅日報）；
  // 用精選 fallback 時就用**材料自己嘅日期**，唔可以用「今日」——
  // 否則喺 00:00–08:00 之間跑會先佔用當日嘅 -roundup 名，
  // 令 08:00 出刊之後嘅真日報匯總稿被增量守衛永久跳過（詳見 lib/aihot.mjs 嘅 materialDateOf）。
  const beijingToday = beijingDateOf(new Date());
  const baseDate = dailyDate ?? materialDateOf(items, beijingToday);
  const base = `${baseDate}-roundup`;
  if (!dailyDate) console.log(`   材料日期 ${baseDate}（唔用今日 ${beijingToday}）→ ${base}`);

  // 增量：已經有稿而且已打包就唔重生成（唔覆寫已覆核嘅稿、唔白花 token）。
  if (skipExisting && existsSync(path.join(config.outDir, `${base}.md`)) && existsSync(path.join(config.outDir, "publish", base, "publish.json"))) {
    console.log(`⏭ ${base} 已存在而且已打包，跳過（唔重生成）`);
    return;
  }

  /**
   * ASCII 標記行：畀外部（`daily-run.ps1` 等）機械判斷匯總稿**真嘅用咗**邊個來源。
   * 一定要放喺跳過守衛**之後** —— 放喺前面嘅話，空跑（跳過）都會印「picks」，
   * 令外部誤以為今次生成咗一條精選匯總稿（實測踩過）。
   * 為何用 ASCII：PowerShell 5.1 讀冇 BOM 嘅非 ASCII `.ps1` 會亂碼，
   * 所以對外用嘅訊號一律用 ASCII，唔靠比對中文輸出。
   */
  console.log(`roundup-source: ${dailyDate ? "daily" : "picks"}${dailyDate ? ` ${dailyDate}` : ""}`);

  const mat = material(items, scopeLabel);
  console.log("\n生成匯總稿…");
  const r = await chat({ system: SYSTEM, user: mat, maxTokens: 1600 });
  const parsed = parse(r.content);
  // 公司名正規化（同 stage1-script 一致）：規則要求保留英文原名，但模型唔一定跟。
  const draftTitle = normalizeCompanyNames(parsed.title);
  const tags = normalizeCompanyNames(parsed.tags);
  const fit = await fitLength(normalizeCompanyNames(parsed.script), mat);
  const script = fit.script;

  // 接地審查：攞全部材料一齊比對（匯總稿橫跨多則，逐則比對會誤報）
  const combined = {
    title: draftTitle,
    originalTitle: items.map((i) => i.originalTitle ?? "").join("\n"),
    summary: items.map((i) => i.summary ?? "").join("\n"),
    reason: items.map((i) => i.reason ?? "").join("\n"),
    source: items.map((i) => i.source?.name ?? "").join("\n"),
    links: { original: items.map((i) => i.links?.original ?? "").join("\n") },
  };
  const audit = auditScript(script, draftTitle, combined);

  mkdirSync(path.join(config.outDir, ".tmp"), { recursive: true });

  // 卡片內文（machine 生成，唔經模型）：每則一行摘要
  const cardSummary = items
    .map((it) => `・${it.title}（${it.source?.name ?? "?"}）`)
    .join("\n");

  const md = [
    `# ${draftTitle}`,
    "",
    `> 生成於 ${new Date().toISOString()} ｜ 模型 ${r.model} ｜ 語言 zh-Hant ｜ 匯總 ${items.length} 則 ｜ 目標 ${targetSeconds} 秒`,
    "",
    "## 口播稿",
    "",
    script,
    "",
    "## 標籤",
    "",
    tags || "（無）",
    "",
    "## 摘要",
    "",
    cardSummary,
    "",
    "---",
    "",
    auditBlock(audit),
    "## 來源與披露（機器生成，唔經模型）",
    "",
    `- 匯總時間範圍：${scopeLabel}（來源：${origin}）`,
    "",
    ...items.flatMap((it, i) => [
      `### ${i + 1}. ${it.title}`,
      `- 來源媒體：${it.source?.name ?? "未知"}`,
      `- 原文連結：${it.links?.original ?? "（無）"}`,
      `- AIHOT 分類／評分：${it.category ?? "-"} / ${it.score ?? "-"}`,
      "",
    ]),
    "### 生成式 AI 披露",
    "",
    "本片腳本由 AI 生成，旁白為合成語音。事實陳述引自上述來源；觀點與解讀部分為本頻道分析，不代表原媒體立場。",
    "",
  ].join("\n");

  mkdirSync(config.outDir, { recursive: true });
  writeFileSync(path.join(config.outDir, `${base}.md`), md, "utf8");
  writeFileSync(path.join(config.outDir, `${base}.txt`), script.replace(/[*_`>#]/g, "").replace(/\n{2,}/g, "\n").trim() + "\n", "utf8");
  writeFileSync(path.join(config.outDir, ".tmp", "last-run.json"), JSON.stringify({ at: new Date().toISOString(), bases: [base] }, null, 2), "utf8");

  // 用量記帳
  const usageFile = path.join(config.outDir, "usage.json");
  let usage = { runs: [] };
  try {
    usage = JSON.parse(readFileSync(usageFile, "utf8"));
    if (!Array.isArray(usage.runs)) usage = { runs: [] };
  } catch {
    usage = { runs: [] };
  }
  usage.runs.push({ at: new Date().toISOString(), model: config.llm.model, kind: "roundup", scripts: 1, calls: llmUsage.calls, inputTokens: llmUsage.inputTokens, outputTokens: llmUsage.outputTokens });
  usage.totals = usage.runs.reduce(
    (a, x) => ({ calls: a.calls + (x.calls ?? 0), inputTokens: a.inputTokens + (x.inputTokens ?? 0), outputTokens: a.outputTokens + (x.outputTokens ?? 0) }),
    { calls: 0, inputTokens: 0, outputTokens: 0 },
  );
  writeFileSync(usageFile, JSON.stringify(usage, null, 2), "utf8");

  const n = script.replace(/\s/g, "").length;
  console.log(`\n✅ ${base}`);
  console.log(`   標題：${draftTitle}`);
  console.log(`   口播 ${n} 字${fit.gaveUp ? "  ⚠ 長度仍不達標" : fit.rounds ? `（已修正 ${fit.rounds} 次）` : ""} → out/${base}.md / .txt`);
  if (audit.errors.length) for (const e of audit.errors) console.log(`   ✖ 接地審查：${e}`);
  if (audit.warnings.length) for (const w of audit.warnings) console.log(`   ⚠ 接地審查：${w}`);
  if (!audit.errors.length && !audit.warnings.length) console.log("   ✅ 接地審查通過");
  console.log(`\n接落去：node stage2-voice.mjs --base ${base} && node stage3-video.mjs --base ${base}`);
}

await main();
