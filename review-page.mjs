#!/usr/bin/env node
// 離線覆核頁：把待上載嘅片、卡片、口播稿、來源、核對清單集中到一個 HTML。
//
//   node review-page.mjs            # 產生 out/review.html
//   node review-page.mjs --open     # 順便用預設瀏覽器打開
//
// 為何要呢個：覆核原本要開十幾個檔案（mp4、png、md…）散住睇，
// 最關鍵嘅一步（人眼判斷內容收唔收貨）反而最麻煩。呢個頁面用 file:// 直接開，
// 零依賴、唔需要伺服器；剔選狀態用 localStorage 保存，重開都仲喺度。
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { config } from "./config.mjs";

const open = process.argv.includes("--open");
const outDir = config.outDir;
const publishDir = path.join(outDir, "publish");
const videoDir = path.join(outDir, "video");
const cardDir = path.join(outDir, "card");
const voiceDir = path.join(outDir, "voice");

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const readJson = (p, fb) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return fb;
  }
};

/** 由 .md 取口播稿全文、標籤、接地審查狀態、來源清單。 */
function readMd(base) {
  const p = path.join(outDir, `${base}.md`);
  if (!existsSync(p)) return null;
  const text = readFileSync(p, "utf8");
  const title = (text.split(/\r?\n/).find((l) => l.startsWith("# ")) ?? "").replace(/^#\s*/, "").trim();
  const script = ((text.split(/^## 口播稿\s*$/m)[1] ?? "").split(/^## 標籤\s*$/m)[0] ?? "").trim();
  const tags = ((text.split(/^## 標籤\s*$/m)[1] ?? "").split(/^## /m)[0] ?? "").trim();
  const auditSec = (text.split("## 自動接地檢查（機器生成）")[1] ?? "").split("## 來源與披露")[0] ?? "";
  const audit = !auditSec
    ? { level: "stale", label: "🚫 舊稿：冇接地審查記錄，唔應該上載" }
    : auditSec.includes("❌")
      ? { level: "error", label: "❌ 接地審查有必須處理嘅問題", body: auditSec.trim() }
      : auditSec.includes("⚠")
        ? { level: "warn", label: "⚠️ 接地審查：有項目待覆核", body: auditSec.trim() }
        : { level: "ok", label: "✅ 接地審查通過（數字與專名全部對得上）" };
  const sources = [...text.matchAll(/^- 來源媒體：(.+)$/gm)].map((m) => m[1].trim());
  const links = [...text.matchAll(/^- 原文連結：(.+)$/gm)].map((m) => m[1].trim());
  return { title, script, tags, audit, sources, links };
}

// 待上載集合＝已打包嘅（同覆核台一致）
const bases = existsSync(publishDir)
  ? readdirSync(publishDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(path.join(publishDir, d.name, "publish.json")))
      .map((d) => d.name)
      .sort()
      .reverse()
  : [];

if (!bases.length) {
  console.log("out/publish 內冇已打包嘅片，先跑 stage4-package.mjs。");
  process.exit(0);
}

const durations = readJson(path.join(voiceDir, "duration.json"), {});
const usage = readJson(path.join(outDir, "usage.json"), { totals: null });
const voiceSamples = readdirSync(path.join(outDir, "voice-samples"), { withFileTypes: true })
  .filter((d) => d.isFile() && d.name.endsWith(".mp3"))
  .map((d) => d.name);

const cardsOf = (base) =>
  existsSync(cardDir) ? readdirSync(cardDir).filter((f) => f.startsWith(base) && f.endsWith(".png")).sort() : [];

const CHECKLIST = [
  ["fact", "事實：標題與口播內容有冇同原文矛盾？數字（版本、參數、價格、日期）對唔對？"],
  ["duty", "責任：有冇把「據報／聲稱」寫成已確定？有冇未經判決就暗示某方有責？"],
  ["ip", "版權：畫面全部自己生成（純文字卡），冇用第三方圖片或影片。"],
  ["ai", "披露：YouTube Studio 上載時喺「Altered content」揀『是』（旁白為 AI 合成）。"],
  ["play", "播一次：字幕同步、發音正常、無爆框。"],
];

const totalSeconds = bases.reduce((a, b) => a + (durations[b]?.seconds ?? 0), 0);

const items = bases
  .map((base) => {
    const meta = readJson(path.join(publishDir, base, "publish.json"), {});
    const md = readMd(base) ?? { title: meta.title ?? base, script: "", tags: "", audit: { level: "stale", label: "🚫 冇稿" }, sources: [], links: [] };
    const d = durations[base];
    const cards = cardsOf(base);
    const badge = { ok: "ok", warn: "warn", error: "bad", stale: "bad" }[md.audit.level] ?? "warn";
    /**
     * 上載用文字：直接顯示封包內 title／description／tags 嘅**原文**。
     * 為何要：之前用戶要逐條開 3 個檔（14 條 = 42 次），順手貼錯條係好現實嘅錯誤，
     * 而說明欄貼錯會連帶披露同來源連結都錯。呢度撳一下框就全選，Ctrl+C 即貼。
     * （刻意唔用 clipboard API —— file:// 之下行為唔一致；onclick 全選到邊都work。）
     */
    const uploadBlocks = ["title.txt", "description.txt", "tags.txt"]
      .map((f) => {
        const p = path.join(publishDir, base, f);
        if (!existsSync(p)) return { f, content: `（冇 ${f} —— 先跑 stage4-package.mjs）`, rows: 2 };
        const content = readFileSync(p, "utf8").trimEnd();
        return { f, content, rows: Math.min(14, Math.max(1, content.split("\n").length + 1)) };
      })
      .map(({ f, content, rows }) => `<label>${f}</label><textarea readonly rows="${rows}" spellcheck="false" onclick="this.select()">${esc(content)}</textarea>`)
      .join("");
    return `
  <section class="item">
    <h2>${esc(md.title)}</h2>
    <p class="meta">
      <span class="badge ${badge}">${esc(md.audit.label)}</span>
      ${d ? `<span class="pill">${d.chars} 字 · ${d.seconds} 秒 · 字幕 ${d.cues} 條</span>` : ""}
      <span class="pill">${esc(base)}</span>
    </p>
    ${md.audit.body ? `<pre class="audit">${esc(md.audit.body)}</pre>` : ""}
    <div class="grid">
      <div>
        <h3>影片（點播放）</h3>
        <video controls preload="metadata" src="video/${esc(base)}.mp4"></video>
        <p class="hint">下載：<code>out/publish/${esc(base)}/video.mp4</code></p>
      </div>
      <div>
        <h3>縮圖（YouTube 用）</h3>
        ${existsSync(path.join(videoDir, `${base}.thumb.png`)) ? `<img class="thumb" src="video/${esc(base)}.thumb.png" alt="縮圖">` : "<p>（冇）</p>"}
        ${cards.map((c) => `<h3>圖文卡片</h3><img class="card" src="card/${esc(c)}" alt="卡片">`).join("")}
      </div>
    </div>
    <details class="upload" open>
      <summary>上載用文字（撳一下個框就全選，再 Ctrl+C）</summary>
      ${uploadBlocks}
    </details>
    <details>
      <summary>口播稿全文</summary>
      <pre class="script">${esc(md.script)}</pre>
    </details>
    <details>
      <summary>來源（${md.sources.length}）</summary>
      <ul>${md.links.map((l, i) => `<li>${esc(md.sources[i] ?? "")} — <a href="${esc(l)}" target="_blank" rel="noreferrer">${esc(l)}</a></li>`).join("")}</ul>
      ${md.tags ? `<p class="hint">標籤：${esc(md.tags)}</p>` : ""}
    </details>
    <fieldset class="checks" data-base="${esc(base)}">
      <legend>上載前人手確認</legend>
      ${CHECKLIST.map(([k, label]) => `<label><input type="checkbox" data-k="${k}"> ${esc(label)}</label>`).join("")}
    </fieldset>
  </section>`;
  })
  .join("\n");

const html = `<!doctype html>
<html lang="zh-Hant">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>覆核頁 · AI 快訊</title>
<style>
  :root { --bg:#0f1a26; --card:#152233; --line:#24384f; --fg:#e6edf5; --dim:#93a4b8; --accent:#3fb6a8; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.6 system-ui,"Microsoft JhengHei",sans-serif; }
  header, footer { padding:28px 24px; border-bottom:1px solid var(--line); }
  footer { border-top:1px solid var(--line); border-bottom:none; color:var(--dim); }
  main { padding:0 24px 60px; max-width:1180px; margin:0 auto; }
  h1 { margin:0 0 8px; font-size:26px; }
  h2 { margin:0 0 10px; font-size:21px; }
  h3 { margin:18px 0 6px; font-size:15px; color:var(--dim); font-weight:600; }
  .meta { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin:0 0 12px; }
  .badge { padding:3px 10px; border-radius:99px; font-size:13px; }
  .badge.ok { background:#12362f; color:#6ee7c4; }
  .badge.warn { background:#3a3213; color:#f2d17a; }
  .badge.bad { background:#3d1a1e; color:#f7a3a3; }
  .pill { padding:3px 10px; border-radius:99px; font-size:13px; background:#1c2b3d; color:var(--dim); }
  .stats { display:flex; flex-wrap:wrap; gap:18px; color:var(--dim); font-size:14px; }
  .item { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:20px; margin:22px 0; }
  .grid { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:22px; }
  @media (max-width:820px) { .grid { grid-template-columns:1fr; } }
  video { width:100%; max-width:340px; border-radius:10px; background:#000; display:block; }
  img.thumb, img.card { width:100%; max-width:420px; border-radius:10px; display:block; }
  pre { background:#0c1622; border:1px solid var(--line); border-radius:10px; padding:14px; overflow:auto; white-space:pre-wrap; }
  pre.audit { font-size:13px; color:#f2d17a; }
  pre.script { font-size:15px; }
  details { margin-top:14px; }
  summary { cursor:pointer; color:var(--accent); }
  fieldset { margin:16px 0 0; border:1px solid var(--line); border-radius:10px; padding:12px 14px; }
  legend { color:var(--dim); font-size:14px; padding:0 6px; }
  .checks label { display:block; padding:5px 0; font-size:14px; cursor:pointer; }
  .checks input { margin-right:8px; }
  a { color:var(--accent); word-break:break-all; }
  code { background:#0c1622; padding:1px 6px; border-radius:5px; font-size:13px; }
  .hint { color:var(--dim); font-size:13px; margin:6px 0 0; }
  ul { margin:6px 0; padding-left:20px; }
  .sample { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:16px; margin:18px 0; }
  audio { width:100%; max-width:420px; }
  .upload label { display:block; margin:12px 0 4px; font-size:12px; color:var(--dim); letter-spacing:.04em; }
  .upload textarea { width:100%; box-sizing:border-box; background:#0c1622; color:#dbe6f0; border:1px solid var(--line);
    border-radius:8px; padding:10px; font:13px/1.55 ui-monospace,Consolas,monospace; resize:vertical; }
  .upload textarea:focus { outline:2px solid var(--accent); }
  .done { opacity:.55; }
</style>
<header>
  <h1>覆核頁 · AI 快訊</h1>
  <div class="stats">
    <span>待上載 <b>${bases.length}</b> 條</span>
    <span>總片長 <b>${(totalSeconds / 60).toFixed(1)}</b> 分鐘</span>
    ${usage.totals ? `<span>累計 LLM：<b>${usage.totals.calls}</b> 次呼叫 · 輸入 <b>${usage.totals.inputTokens.toLocaleString()}</b> · 輸出 <b>${usage.totals.outputTokens.toLocaleString()}</b> token</span>` : ""}
    <span>產生於 ${new Date().toLocaleString("zh-HK")}</span>
  </div>
  <p class="hint">剔選狀態會自動保存喺呢個瀏覽器（localStorage），重開都仲喺度。呢頁用 <code>file://</code> 直接開就得，唔需要伺服器。</p>
</header>
<main>
${
  voiceSamples.length
    ? `<div class="sample">
  <h2>先把聲音揀定</h2>
  <p class="hint">下面係同一篇稿、三個粵語聲音。揀好之後改 <code>TTS_VOICE</code>（或在 <code>config.mjs</code> 改 <code>tts.voice</code>）再重跑第 2、3 環。</p>
  ${voiceSamples.map((f) => `<h3>${esc(f.replace(/\.mp3$/, ""))}</h3><audio controls preload="none" src="voice-samples/${esc(f)}"></audio>`).join("")}
</div>`
    : ""
}
${items}
<section class="item">
  <h2>上載步驟（每條約 1 分鐘）</h2>
  <ol>
    <li>YouTube Studio → 建立 → 上載影片 → 揀 <code>out/publish/&lt;檔名&gt;/video.mp4</code></li>
    <li>標題貼 <code>title.txt</code>；說明貼 <code>description.txt</code>（內含來源連結同 AI 披露）</li>
    <li>可見性先揀<b>私人</b>，自己播一次</li>
    <li>「Altered content」聲明揀<b>『是』</b>（旁白為 AI 合成）</li>
    <li>上載 <code>thumbnail.png</code> 做自訂縮圖</li>
    <li>確認無誤 → 改為<b>公開</b></li>
  </ol>
  <p class="hint">為何唔係全自動：YouTube Data API 對未通過審核嘅新專案，用 API 上載嘅影片會被<b>鎖為私人</b>。詳見 <code>out/publish/CHECKLIST.md</code>。</p>
</section>
</main>
<footer>AI 快訊 · 內容生產線覆核頁 · 由自架 AIHOT 引擎產生</footer>
<script>
  for (const box of document.querySelectorAll(".checks")) {
    const base = box.dataset.base;
    for (const cb of box.querySelectorAll("input[type=checkbox]")) {
      const key = "review:" + base + ":" + cb.dataset.k;
      cb.checked = localStorage.getItem(key) === "1";
      cb.addEventListener("change", () => {
        localStorage.setItem(key, cb.checked ? "1" : "0");
        box.classList.toggle("done", [...box.querySelectorAll("input")].every((i) => i.checked));
      });
    }
    box.classList.toggle("done", [...box.querySelectorAll("input")].every((i) => i.checked));
  }
</script>
</html>
`;

const target = path.join(outDir, "review.html");
writeFileSync(target, html, "utf8");
console.log(`✅ 覆核頁：${target}`);
console.log(`   ${bases.length} 條片、${voiceSamples.length} 個聲音樣本`);
if (open) spawn("cmd", ["/c", "start", "", target], { detached: true, stdio: "ignore" }).unref();
else console.log(`   打開：start "" "${target}"`);
