#!/usr/bin/env node
// 一鍵跑完整條生產線，並產出 out/REVIEW.md（統一覆核台）
//
//   node make.mjs                          # 最新 1 條，跑齊全部階段
//   node make.mjs --limit 3                # 3 條
//   node make.mjs --limit 3 --min-score 75 # 只做 75 分以上的精選
//   node make.mjs --skip cards,package     # 跳過某些階段（script/voice/video/cards/package）
//   node make.mjs --ai                     # 加做 AI 視覺層（②B 分鏡計劃 + ③B 生成背景 + ③用 ai 背景）
//
// 階段順序：口播稿 → 匯總稿 → 配音字幕 → 影片縮圖 → 圖文卡片 → 發佈封包 → 覆核台
// 每一步都係獨立行程；任何一步失敗都會即時停下並保留先前產出（唔會中途清走）。
//
// 【為何 AI 視覺層預設唔開】一次生成平均 3.3–3.8 分鐘／條片段，一條 60 秒稿要 10–13 條，
// 即係 40–50 分鐘。日常跑（`--new-only`）唔應該無聲無息卡住成個鐘，
// 所以要用 `--ai` 明確開啟。已生成嘅片段會斷點續跑，唔會重複燒時間。
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);
const limit = arg("limit", "1");
const minScore = arg("min-score", null);
const skip = new Set((arg("skip", "") || "").split(",").map((s) => s.trim()).filter(Boolean));
/**
 * --new-only：只做未生成過嘅稿（增量）。
 * 跑一星期時每日用呢個：唔會重做同一批新聞、唔會改動已覆核過嘅稿、亦唔會白花 token。
 */
const newOnly = flag("new-only");
/**
 * --ai：加做 AI 視覺層（第 1 層）。分鏡計劃同片段生成都係獨立行程，
 * 而且生成階段係**斷點續跑**嘅（已存在嘅片段會跳過），所以中途停咗可以再叫。
 */
const aiVisual = flag("ai");

const node = process.execPath;
const here = import.meta.dirname;

const stages = [
  {
    key: "script",
    label: "① 口播稿（含接地審查）",
    script: "stage1-script.mjs",
    args: ["--limit", limit, ...(minScore ? ["--min-score", minScore] : []), ...(newOnly ? ["--skip-existing"] : [])],
  },
  /**
   * ①B 匯總稿：把上游日報變成「今日 AI 圈有幾件事」嘅一條片。
   *
   * 為何要入編排器：日報→文案／視頻係用家講明嘅核心用途，
   * 而 stage1b 之前只可以人手叫 —— 結果日報出咗都冇人用。
   * 佢會優先讀上游日報；未出刊就退返去用窗口內精選，所以唔會空手而回。
   */
  { key: "roundup", label: "①B 匯總稿（優先用上游日報）", script: "stage1b-roundup.mjs", args: [...(newOnly ? ["--skip-existing"] : [])] },
  { key: "voice", label: "② 粵語配音 + 字幕", script: "stage2-voice.mjs", args: [] },
  /**
   * ②B 分鏡計劃必須排喺 ② 之後：佢讀嘅係 SRT 時間軸（② 嘅產出），
   * 段落切點以字幕為唯一真相。次序即執行次序，掉亂就會攞唔到時間軸。
   */
  ...(aiVisual ? [{ key: "plan", label: "②B AI 分鏡計劃（逐段提示詞）", script: "stage2b-visual-plan.mjs", args: [] }] : []),
  ...(aiVisual ? [{ key: "bg", label: "③B AI 背景生成 + 拼接（慢，可斷點續跑）", script: "gen-ai-bg.mjs", args: [] }] : []),
  { key: "video", label: "③ 影片 + 縮圖 + 說明欄", script: "stage3-video.mjs", args: aiVisual ? ["--bg", "ai"] : [] },
  { key: "cards", label: "④ 圖文卡片", script: "stage5-card.mjs", args: [] },
  { key: "package", label: "⑤ 發佈封包", script: "stage4-package.mjs", args: [] },
];

const started = new Date();
const outDir = config.outDir;

/** 讀 JSON，失敗回傳 fallback。定義在最前，避免「先用後定義」（實測踩過兩次）。 */
const readJson = (p, fb) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return fb;
  }
};

console.log(`=== 內容生產線　${started.toISOString()}　${limit} 條 ===\n`);

/**
 * 第一階段寫出本次清單，其餘階段只做清單上嘅稿。
 * 唔可以靠各階段自己 readdir 取「前 N 個」—— 檔案次序唔保證一致，
 * 會出現「配音做 A、影片做 B」嘅錯配（實測踩過）。
 */
let runBases = null;
/** 增量模式下冇新內容係正常結果，唔算失敗 —— 但要跳過後面嘅生產階段。 */
let nothingNew = false;

for (const s of stages) {
  if (skip.has(s.key)) {
    console.log(`\n--- ${s.label}　（已跳過）`);
    continue;
  }
  // 清單階段（口播稿、匯總稿）唔跟 nothingNew 跳 —— 匯總稿係獨立嘅一條片，
  // 就算今日冇新精選，只要有日報就應該出。
  if (nothingNew && s.key !== "script" && s.key !== "roundup") {
    console.log(`\n--- ${s.label}　（冇新內容，跳過）`);
    continue;
  }
  const downstream = s.key !== "script" && s.key !== "roundup";
  const args = [...s.args];
  if (downstream) {
    /**
     * 下游階段一律跟「本次清單」做，而且 `--limit` 要用**清單長度**，
     * 唔可以用使用者嘅 `--limit` —— 清單可以長過 limit。
     * 實測踩過：`--limit 1` 但同時有「1 條新稿 + 1 條匯總稿」＝ 2 條清單，
     * 而各階段係 `filter(--base)` 之後 `slice(0, limit)`，
     * 於是字母序第一條以外嘅會被**靜默漏做**。
     */
    if (runBases?.length) args.push("--limit", String(runBases.length), "--base", runBases.join(","));
    else args.push("--limit", limit);
  }
  console.log(`\n--- ${s.label}`);
  const lastRunFile = path.join(outDir, ".tmp", "last-run.json");
  const stampBefore = existsSync(lastRunFile) ? statSync(lastRunFile).mtimeMs : 0;
  const r = spawnSync(node, [path.join(here, s.script), ...args], {
    cwd: here,
    stdio: "inherit",
  });
  if (r.status !== 0) {
    console.error(`\n✖ 階段「${s.label}」失敗（exit ${r.status}），已停止。先前產出保留。`);
    process.exit(r.status ?? 1);
  }
  if (s.key === "script" || s.key === "roundup") {
    /**
     * `last-run.json` 只有在**真嘅生成過稿**時才會被清單階段重寫。
     * 所以佢冇被改動 = 本次冇產出 —— 唔可以照讀入面嘅舊清單，
     * 否則第二至五階段會拿住**上一次嘅清單**重新加工舊稿。
     * 實測踩過：增量模式空跑一次就令其中一條已覆核嘅稿被重新配音＋重渲染。
     */
    const stampAfter = existsSync(lastRunFile) ? statSync(lastRunFile).mtimeMs : 0;
    const produced = stampAfter === stampBefore ? [] : (readJson(lastRunFile, null)?.bases ?? []);

    if (s.key === "roundup") {
      // 匯總稿有出就併入清單，令第二至五階段一併做埋佢；冇出就當冇事。
      if (produced.length) {
        runBases = [...(runBases ?? []), ...produced].filter((b, i, a) => a.indexOf(b) === i);
        nothingNew = false;
        console.log(`   匯總稿加入清單：${produced.join(", ")}（清單共 ${runBases.length} 條）`);
      } else {
        console.log("   （本次冇匯總稿）");
      }
      continue;
    }

    if (!produced.length) {
      runBases = [];
      if (newOnly) {
        nothingNew = true;
        console.log("\n✅ 本次冇新內容（第一階段冇改動清單）—— 增量模式唔會重做舊稿。");
      } else {
        console.error("\n✖ 第一階段冇產出任何稿，停止（唔想對舊稿重複加工）。");
        process.exit(1);
      }
    } else {
      runBases = produced;
      console.log(`   本次清單：${runBases.length} 條`);
    }
  }
}

// 若跳過第一階段（只重建覆核台），用上次跑落嘅清單
if (!runBases) {
  runBases = readJson(path.join(outDir, ".tmp", "last-run.json"), null)?.bases ?? [];
}

// ── 發佈前檢查：平台限制 + 合規（披露／來源連結）────────────────────────────
console.log(`\n--- ⑥ 發佈前檢查（平台限制 + 合規）`);
const pub = spawnSync(node, [path.join(here, "check-publish.mjs")], { cwd: here, stdio: "inherit" });
const pubOk = pub.status === 0;

// ── 影片字幕 QA：機械驗證字幕真係出現在畫面上 ─────────────────────────────
// 唔靠肉眼抽查：逐條字幕量字幕帶嘅白色像素比例，並用片頭做陰性對照。
// 刻意檢查**全部**影片而唔止本次 —— 任何一條可能上載嘅片都應該字幕正常。
console.log(`\n--- ⑦ 影片字幕 QA（全部影片）`);
const qa = spawnSync(node, [path.join(here, "check-video.mjs")], {
  cwd: here,
  stdio: "inherit",
});
const qaOk = qa.status === 0;

// ── 離線覆核頁：把影片／卡片／稿件／來源／核對清單集中到一個 HTML ─────────────
console.log(`\n--- ⑧ 產生離線覆核頁`);
spawnSync(node, [path.join(here, "review-page.mjs")], { cwd: here, stdio: "inherit" });

// ── 覆核台 ────────────────────────────────────────────────────────────────
const durations = readJson(path.join(outDir, "voice", "duration.json"), {});
const usage = readJson(path.join(outDir, "usage.json"), { runs: [], totals: null });

const auditOf = (md) => {
  const sec = (md.split("## 自動接地檢查（機器生成）")[1] ?? "").split("## 來源與披露")[0];
  if (!sec) return { level: "stale", text: "**舊稿：冇接地審查記錄 —— 唔應該上載**（請重新生成）" };
  if (sec.includes("❌")) return { level: "error", text: sec.trim() };
  if (sec.includes("⚠")) return { level: "warn", text: sec.trim() };
  return { level: "ok", text: "通過：數字與專名全部對得上，無禁用詞" };
};

// 覆核台列出**所有已打包待上載**嘅片 —— 呢個先係你要核對嘅實際集合。
// 唔用「本次清單」，否則跑完一條匯總稿，覆核台就會縮到只剩佢，其他片會消失。
const publishDir = path.join(outDir, "publish");
const packaged = existsSync(publishDir)
  ? readdirSync(publishDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(path.join(publishDir, d.name, "publish.json")))
      .map((d) => d.name)
      .sort()
      .reverse()
  : [];
const bases = (packaged.length ? packaged : runBases ?? []).filter((b) => existsSync(path.join(outDir, `${b}.md`)));

const lines = [
  "# 覆核台",
  "",
  `生成時間：${new Date().toISOString()}　·　條數：${bases.length}`,
  "",
  "> **最後一道防線。** 自動接地審查只擋機械性幻覺（數字、專名、禁用詞）；",
  "> 事實有冇同原文矛盾、有冇把「據報／聲稱」寫成已確定、語氣是否恰當，**仍然要你判斷**。",
  "",
];
if (usage.totals) {
  lines.push(
    `累計 LLM 用量：**${usage.totals.calls}** 次呼叫、輸入 **${usage.totals.inputTokens.toLocaleString()}** token、輸出 **${usage.totals.outputTokens.toLocaleString()}** token`,
    "",
  );
}
lines.push(
  `發佈前檢查：${pubOk ? "✅ 平台限制與合規全部合格" : "❌ **有問題 —— 見上方輸出，唔好上載**"}`,
  `影片字幕 QA：${qaOk ? "✅ 逐條字幕均已驗證出現在畫面上" : "❌ **有問題 —— 見上方 QA 輸出，唔好上載**"}`,
  "",
);

const icon = { ok: "✅", warn: "⚠️", error: "❌", stale: "🚫" };

/**
 * 覆核台「口播」欄嘅資料。優先用第二階段嘅記錄；記錄缺失時**由磁碟重建**
 * （mp3 時長 + .txt 字數 + .srt 條數）。
 * 為何要重建：記錄檔曾經被覆寫而只剩一條，其餘 13 條嘅「口播」欄靜默變成「—」——
 * 而覆核台正正叫你判斷「口播內容有冇同原文矛盾」，少咗呢欄就少咗把關。
 */
function durationOf(base) {
  if (durations[base]) return durations[base];
  const txt = path.join(outDir, `${base}.txt`);
  const mp3 = path.join(outDir, "voice", `${base}.mp3`);
  if (!existsSync(txt) || !existsSync(mp3)) return null;
  const chars = readFileSync(txt, "utf8").replace(/\s/g, "").length;
  const probe = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp3], { encoding: "utf8" });
  const seconds = Number((probe.stdout || "0").trim()) || 0;
  if (!seconds) return null;
  const srt = path.join(outDir, "voice", `${base}.srt`);
  const cues = existsSync(srt) ? readFileSync(srt, "utf8").split(/\r?\n/).filter((l) => l.includes("-->")).length : 0;
  let targetSeconds = config.tts.targetSeconds;
  const md = path.join(outDir, `${base}.md`);
  if (existsSync(md)) {
    const m = /目標\s+(\d+)\s*秒/.exec(readFileSync(md, "utf8").slice(0, 600));
    if (m) targetSeconds = Number(m[1]);
  }
  return {
    voice: config.tts.voice,
    chars,
    seconds: Number(seconds.toFixed(2)),
    charsPerMinute: Math.round(chars / (seconds / 60)),
    cues,
    targetSeconds,
    derived: true,
  };
}

for (const base of bases) {
  const mdPath = path.join(outDir, `${base}.md`);
  const md = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : "";
  const title = (md.split(/\r?\n/).find((l) => l.startsWith("# ")) ?? "").replace(/^#\s*/, "").trim() || base;
  const a = auditOf(md);
  const d = durationOf(base);
  const video = path.join(outDir, "video", `${base}.mp4`);
  const thumb = path.join(outDir, "video", `${base}.thumb.png`);
  const cards = readdirSync(path.join(outDir, "card")).filter((f) => f.startsWith(base));
  const pkg = path.join(outDir, "publish", base);
  /**
   * 原文連結。覆核台叫用戶判斷「事實有冇同原文矛盾」，但淨係畀個標題同秒數
   * 根本冇辦法核對 —— 一定要畀佢撳得到原文。匯總稿會有多條，逐條列出。
   */
  const sources = [...md.matchAll(/^-\s*原文連結：(\S+)/gm)].map((m) => m[1]);
  // 用「　」分隔而唔用 <br>：純文字閱讀器（例如記事本）都讀得通。
  const sourceCell = sources.length
    ? sources.map((u, i) => (sources.length > 1 ? `${i + 1}. ${u}` : u)).join("　")
    : "—";

  lines.push(
    `## ${icon[a.level]} ${title}`,
    "",
    `| | |`,
    `|---|---|`,
    `| 檔名 | \`${base}\` |`,
    d ? `| 口播 | ${d.chars} 字 → **${d.seconds} 秒**（${d.charsPerMinute} 字/分、字幕 ${d.cues} 條） |` : `| 口播 | — |`,
    `| 口播稿 | \`out/${base}.md\` |`,
    `| 原文 | ${sourceCell} |`,
    `| 影片 | ${existsSync(video) ? `\`out/video/${base}.mp4\`（${Math.round(readFileSync(video).length / 1024)} KB）` : "—"} |`,
    `| 縮圖 | ${existsSync(thumb) ? `\`out/video/${base}.thumb.png\`` : "—"} |`,
    `| 卡片 | ${cards.length ? cards.map((c) => `\`${c}\``).join("、") : "—"} |`,
    `| 封包 | ${existsSync(pkg) ? `\`out/publish/${base}/\`` : "—"} |`,
    `| 接地審查 | ${a.level === "ok" ? "✅ " + a.text : "**" + a.text.replace(/\n+/g, " ").slice(0, 200) + "**"} |`,
    "",
    "**上載前人手確認：**",
    "",
    "- [ ] 事實：撳上面「原文」條連結，標題同口播內容有冇同原文矛盾？數字（版本、參數、價格、日期）對唔對？",
    "- [ ] 責任：有冇把「據報／聲稱」寫成已確定？有冇未經判決就暗示某方有責？",
    "- [ ] 版權：畫面全部自己生成（純文字卡），冇用第三方圖片或影片。",
    "- [ ] 披露：YouTube Studio 上載時在「Altered content」揀『是』（旁白為 AI 合成）。",
    "- [ ] 播一次：字幕同步、發音正常、無爆框。",
    "",
  );
}

lines.push(
  "---",
  "",
  "## 發佈方式",
  "",
  "見 `out/publish/CHECKLIST.md`。手動上載（每條約 1 分鐘）或待 YouTube API 審核通過後用 API。",
  "",
);

const reviewPath = path.join(outDir, "REVIEW.md");
writeFileSync(reviewPath, lines.join("\n"), "utf8");

console.log(`\n=== 完成 ===`);
console.log(`覆核台：${reviewPath}`);
if (usage.totals) {
  console.log(`累計用量：${usage.totals.calls} 次呼叫、輸入 ${usage.totals.inputTokens}、輸出 ${usage.totals.outputTokens} token`);
}
