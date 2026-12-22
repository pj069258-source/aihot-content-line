#!/usr/bin/env node
// 一次過重跑全部驗證，並留低證據。
//
//   node verify-all.mjs
//
// 為何要：項目有 6 個獨立檢查，但冇一個入口可以一次過重跑、留低證據。
// 用戶嘅要求係「每完成一環驗證無問題才進入下一環」—— 咁就應該有一條命令可以隨時 prove 個狀態。
//
// **全部唯讀**：唔會改動任何稿件、影片、卡片、封包。只會寫出 `out/VERIFICATION.md`。
//
// 除咗叫嗰 6 個檢查，呢度仲補上三個**佢哋冇覆蓋**嘅量度：
//   1. 音頻參數全掃（取樣率、響度、真峰值）—— 逐條對目標
//   2. 字幕時間軸對齊（最後一句結束 vs 音頻長度）—— 之前只做過一次性檢查，冇入腳本
//   3. 引擎備份新鮮度（有冇喺 48 小時內成功備份）
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";
import { LOUDNESS, measureLoudness } from "./lib/audio.mjs";

const line = import.meta.dirname;
const outDir = config.outDir;
const videoDir = path.join(outDir, "video");
const voiceDir = path.join(outDir, "voice");

const rows = [];
const notes = [];
const record = (name, ok, detail) => {
  rows.push({ name, ok, detail });
  console.log(`  ${ok === true ? "✅" : ok === false ? "❌" : "—"} ${name}　${detail}`);
};

/** 叫一個檢查腳本，回傳 { ok, summary }。 */
function runCheck(script, pickLast = false) {
  const r = spawnSync(process.execPath, [path.join(line, script)], { cwd: line, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  const summary = pickLast
    ? (lines.filter((l) => /✅|❌|共 \d+/.test(l)).pop() ?? "")
    : (lines.find((l) => /全部通過|項失敗/.test(l)) ?? "");
  return { ok: r.status === 0, summary: summary.slice(0, 110), raw: out };
}

console.log(`\n=== 一次過驗證　${new Date().toISOString()} ===\n`);

// ── 1. 服務 ────────────────────────────────────────────────────────────────
for (const [name, url] of [["api 3011", "http://127.0.0.1:3011/api/health"], ["web 3000", "http://127.0.0.1:3000"]]) {
  let ok = false;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    ok = res.status === 200;
  } catch {
    ok = false;
  }
  record(`服務 ${name}`, ok, ok ? "200" : "無回應");
}

// ── 2. 既有檢查（＋AI 視覺層，只有真係用過呢一層才叫） ──────────────────────
const checks = [
  ["日報映射單元測試", "test-daily.mjs", false],
  ["中文字形／命名", "check-zh.mjs", true],
  ["覆核頁完整性", "check-review.mjs", true],
  ["發佈前檢查", "check-publish.mjs", true],
  ["影片字幕 QA", "check-video.mjs", true],
  ["上游能力自檢", "check-upstream.mjs", true],
];
/**
 * AI 視覺層嘅檢查只喺「真係用過」嘅時候才跑：
 *   · 綠色主調審查 —— 有生成片段就一定要跑（呢個係視覺模仿嘅合規閘）
 *   · 拼接邏輯自我測試 —— 有分鏡計劃就跑（用假片段，唔需要 GPU）
 * 未用過就唔應該當成失敗，否則全新環境跑 verify-all 會無故見紅。
 */
const aiRoot = path.join(outDir, "ai");
const aiBases = existsSync(aiRoot) ? readdirSync(aiRoot).filter((b) => statSync(path.join(aiRoot, b)).isDirectory()) : [];
const hasShots = aiBases.some((b) => {
  const d = path.join(aiRoot, b, "shots");
  return existsSync(d) && readdirSync(d).some((f) => f.endsWith(".mp4"));
});
const hasPlan = aiBases.some((b) => existsSync(path.join(aiRoot, b, "plan.json")));
if (hasShots) checks.push(["AI 視覺綠色主調", "check-ai-visuals.mjs", true]);
if (hasPlan) checks.push(["AI 背景拼接邏輯", "test-ai-bg.mjs", true]);
/**
 * 虛擬主播檢查只喺「真係生成過主播片」時才跑。
 * 冇生成過就唔應該當失敗，否則全新環境跑 verify-all 會無故見紅。
 */
const presenterDir = path.join(line, "assets", "presenter");
const hasPresenter = existsSync(presenterDir) && readdirSync(presenterDir).some((f) => /^full-.*\.mp4$/.test(f) && !f.includes("silent"));
if (hasPresenter) checks.push(["虛擬主播片 QA", "check-presenter.mjs", true]);

for (const [label, script, last] of checks) {
  const r = runCheck(script, last);
  record(label, r.ok, r.summary || `exit ${r.ok ? 0 : 1}`);
}

// ── 3. 音頻參數全掃（既有檢查冇覆蓋） ──────────────────────────────────────
const mp4s = readdirSync(videoDir).filter((f) => f.endsWith(".mp4")).sort();
let audioBad = 0;
const audioRows = [];
for (const f of mp4s) {
  const p = path.join(videoDir, f);
  const pr = spawnSync(config.ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate", "-of", "csv=p=0", p], { encoding: "utf8" });
  const rate = Number((pr.stdout || "0").trim()) || 0;
  const m = measureLoudness(p);
  const lufsOk = m.integrated !== null && Math.abs(m.integrated - LOUDNESS.I) <= 1.5;
  const peakOk = m.truePeak !== null && m.truePeak <= LOUDNESS.TP + 0.2;
  const rateOk = rate === 48000;
  if (!(lufsOk && peakOk && rateOk)) audioBad += 1;
  audioRows.push({ base: f.replace(/\.mp4$/, ""), rate, lufs: m.integrated, tp: m.truePeak, lufsOk, peakOk, rateOk });
}
record(
  "音頻參數全掃",
  audioBad === 0,
  `${mp4s.length} 條：48 kHz / 響度 ${LOUDNESS.I}±1.5 / 真峰值 ≤${LOUDNESS.TP} —— 未達標 ${audioBad} 條`,
);

// ── 4. 字幕時間軸對齊（既有檢查冇覆蓋） ────────────────────────────────────
const toSec = (t) => {
  const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(t.trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : null;
};
let driftBad = 0;
const driftRows = [];
for (const f of mp4s) {
  const base = f.replace(/\.mp4$/, "");
  const srt = path.join(voiceDir, `${base}.srt`);
  if (!existsSync(srt)) continue;
  // 一定要先把 CRLF 正規化：SRT 係 CRLF，而 `split(/\n{2,}/)` 唔會 match `\r\n\r\n`，
  // 成個檔會變成一塊，攞到嘅就係第一句而唔係最後一句（自己嘅檢查捉到過呢個 bug）。
  const cues = readFileSync(srt, "utf8")
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((b) => b.split("\n").find((l) => l.includes("-->")))
    .filter(Boolean);
  if (!cues.length) continue;
  const last = cues[cues.length - 1].split("-->")[1];
  const end = toSec(last);
  const pr = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path.join(videoDir, f)], { encoding: "utf8" });
  const dur = Number((pr.stdout || "0").trim()) || 0;
  const drift = end !== null && dur ? end - dur : null;
  // 最後一句唔應該超過片長（超 = 字幕被切；差太遠 = 尾部有長靜音）
  const ok = drift !== null && drift <= 0.05 && drift > -3;
  if (!ok) driftBad += 1;
  driftRows.push({ base, end, dur, drift, ok });
}
record("字幕時間軸對齊", driftBad === 0, `${driftRows.length} 條：最後一句結束 vs 片長，異常 ${driftBad} 條`);

// ── 5. 引擎備份新鮮度 ──────────────────────────────────────────────────────
const backupDir = "C:\\Users\\Jason\\aihot-backups";
let backupOk = false;
let backupDetail = "冇備份";
if (existsSync(backupDir)) {
  const dumps = readdirSync(backupDir).filter((f) => f.endsWith(".dump")).map((f) => ({ f, t: statSync(path.join(backupDir, f)).mtime }));
  dumps.sort((a, b) => b.t - a.t);
  if (dumps.length) {
    const hours = Math.round(((Date.now() - dumps[0].t.getTime()) / 3600000) * 10) / 10;
    backupOk = hours <= 48;
    backupDetail = `${dumps.length} 份，最新 ${hours} 小時前（${Math.round(statSync(path.join(backupDir, dumps[0].f)).size / 1048576 * 100) / 100} MB）`;
  }
}
record("引擎備份新鮮度", backupOk, backupDetail);

// ── 6. 庫存 ────────────────────────────────────────────────────────────────
// 只認「<日期>-<id>.md」格式嘅稿 —— 唔可以只排除 REVIEW.md，
// 因為 out/ 根目錄仲有 VERIFICATION.md 等報告檔（自己嘅檢查捉到過呢個假警報）。
const SCRIPT_MD = /^\d{4}-\d{2}-\d{2}-.+\.md$/;
const scripts = readdirSync(outDir).filter((f) => SCRIPT_MD.test(f)).length;
const cards = existsSync(path.join(outDir, "card")) ? readdirSync(path.join(outDir, "card")).filter((f) => f.endsWith(".png")).length : 0;
const packages = readdirSync(path.join(outDir, "publish")).filter((f) => statSync(path.join(outDir, "publish", f)).isDirectory()).length;
const samples = existsSync(path.join(outDir, "voice-samples")) ? readdirSync(path.join(outDir, "voice-samples")).filter((f) => f.endsWith(".mp3")).length : 0;
const usage = (() => {
  try {
    return JSON.parse(readFileSync(path.join(outDir, "usage.json"), "utf8")).totals;
  } catch {
    return null;
  }
})();
record(
  "庫存一致",
  scripts === mp4s.length && scripts === cards && scripts === packages,
  `稿 ${scripts}　影片 ${mp4s.length}　卡片 ${cards}　封包 ${packages}　聲音樣本 ${samples}`,
);
if (usage) notes.push(`LLM 用量：${usage.calls} 次呼叫、輸入 ${usage.inputTokens}、輸出 ${usage.outputTokens} token`);

// ── 報告 ───────────────────────────────────────────────────────────────────
const passed = rows.filter((r) => r.ok === true).length;
const failed = rows.filter((r) => r.ok === false).length;
const md = [
  `# 一次過驗證報告`,
  ``,
  `產生時間：${new Date().toISOString()}`,
  ``,
  `**${passed} 項通過、${failed} 項未達標**（全部唯讀，冇改動任何稿件／影片／卡片／封包）`,
  ``,
  `## 檢查結果`,
  ``,
  `| 項目 | 結果 | 證據 |`,
  `|---|---|---|`,
  ...rows.map((r) => `| ${r.name} | ${r.ok === true ? "✅" : r.ok === false ? "❌" : "—"} | ${r.detail.replace(/\|/g, "\\|")} |`),
  ``,
  `## 音頻參數（逐條）`,
  ``,
  `| 稿 | 取樣率 | 響度 LUFS | 真峰值 dBFS |`,
  `|---|---|---|---|`,
  ...audioRows.map((a) => `| \`${a.base}\` | ${a.rate / 1000} kHz ${a.rateOk ? "✅" : "❌"} | ${a.lufs} ${a.lufsOk ? "✅" : "❌"} | ${a.tp} ${a.peakOk ? "✅" : "❌"} |`),
  ``,
  `## 字幕時間軸（逐條）`,
  ``,
  `| 稿 | 最後一句結束 | 片長 | 差異 |`,
  `|---|---|---|---|`,
  ...driftRows.map((d) => `| \`${d.base}\` | ${d.end?.toFixed(2)}s | ${d.dur.toFixed(2)}s | ${d.drift.toFixed(2)}s ${d.ok ? "✅" : "❌"} |`),
  ``,
  ...(notes.length ? [`## 備註`, ``, ...notes.map((n) => `- ${n}`), ``] : []),
  `## 點重跑`,
  ``,
  "```",
  `node verify-all.mjs`,
  "```",
  ``,
].join("\n");
writeFileSync(path.join(outDir, "VERIFICATION.md"), md, "utf8");

console.log(`\n${failed === 0 ? "✅ 全部通過" : `❌ ${failed} 項未達標`}　（通過 ${passed} / ${rows.length}）`);
console.log(`報告：out/VERIFICATION.md\n`);
process.exit(failed ? 1 : 0);
