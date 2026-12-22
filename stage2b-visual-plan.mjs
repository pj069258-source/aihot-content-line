#!/usr/bin/env node
// 第 2B 環：口播稿 + 字幕時間軸 → AI 視覺分鏡計劃（每段配 1–3 條生成提示詞）
//
//   node stage2b-visual-plan.mjs --base 2026-10-07-yr8cuhe0f64pk2piv1h8c9pvo
//   node stage2b-visual-plan.mjs --base <base> --force
//
// 產出：out/ai/<base>/plan.json
//
// 為何要有呢一環而唔係手寫提示詞：生產線要自動跑，唔可以每條稿都靠人手寫分鏡。
// 但「自動」唔等於「放任模型」：段落時間、片段數目範圍、風格尾綴一律由程式算好，
// 模型只負責一件事 —— 將呢一句旁白翻譯成一個抽象畫面。生成之後機械審查，唔過就重問。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config, assertReady } from "./config.mjs";
import { chat, llmUsage } from "./lib/llm.mjs";
import {
  SHOT_ACTUAL_SECONDS,
  aiDirOf,
  auditVisualPlan,
  parseSrt,
  segmentsFromSrt,
  shotCountRange,
} from "./lib/visual.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

assertReady();

const voiceDir = path.join(config.outDir, "voice");
let base = arg("base", null);
if (!base) {
  const all = existsSync(voiceDir)
    ? readdirSync(voiceDir)
        .filter((f) => f.endsWith(".srt"))
        .map((f) => f.replace(/\.srt$/, ""))
        .sort()
    : [];
  base = all[all.length - 1];
}
if (!base) {
  console.error("搵唔到 base，請用 --base 指定（或先跑 stage2-voice.mjs）。");
  process.exit(1);
}

const srtPath = path.join(voiceDir, `${base}.srt`);
const mp3Path = path.join(voiceDir, `${base}.mp3`);
const mdPath = path.join(config.outDir, `${base}.md`);
if (!existsSync(srtPath)) {
  console.error(`搵唔到字幕：${srtPath}（先跑 stage2-voice.mjs）`);
  process.exit(1);
}

const aiDir = aiDirOf(base);
const planPath = path.join(aiDir, "plan.json");
if (existsSync(planPath) && !flag("force")) {
  console.log(`已經有分鏡計劃：${planPath}（要重做請加 --force）`);
  process.exit(0);
}

const mdText = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : "";
const title = (mdText.split(/\r?\n/).find((l) => l.startsWith("# ")) ?? "").replace(/^#\s*/, "").trim() || base;
const sourceName = (/^- 來源媒體：(.+)$/m.exec(mdText) ?? [])[1] ?? "";

const cues = parseSrt(readFileSync(srtPath, "utf8"));
if (!cues.length) {
  console.error("字幕檔解析唔到任何一句。");
  process.exit(1);
}
const totalSeconds = Math.max(...cues.map((c) => c.end));
const segments = segmentsFromSrt(cues, totalSeconds);

const brief = segments
  .map((s) => {
    const r = shotCountRange(s.seconds);
    return `${s.index}. （${s.start.toFixed(2)}–${s.end.toFixed(2)} 秒，長 ${s.seconds.toFixed(2)} 秒）\n   旁白：${s.cue}\n   可配片段數：${r.min}${r.max > r.min ? `–${r.max}` : ""} 條`;
  })
  .join("\n");

const SYSTEM = `你是短視頻的視覺分鏡師。要把一段中文口播稿，逐句翻譯成**抽象概念畫面**的生成提示詞。

【最重要嘅限制：唔可以有品牌、產品、文字】
1. 提示詞一律用**英文**。
2. **唔准**出現任何公司名或產品名（NVIDIA、DGX、Spark、GeForce、RTX、Blackwell、CUDA…），一律唔准。
3. **唔准**出現文字、字母、數字、程式碼、螢幕畫面、儀表板、圖表、標誌、水印。
4. **唔准**出現人物、臉、手、人形。
5. **唔准**出現真實硬件外觀（顯示卡、機箱、迷你主機、手提電腦、伺服器機櫃）。
6. **唔准**用綠色做主調（避免模仿他人品牌視覺）。用深藍、青、紫、暖白。
7. 只可以畫**抽象概念**：發光晶格、粒子流、電路紋理、光的通道、兩個節點之間的光橋、
   逐個亮起的節點群、能量匯聚等等。冇任何可辨識嘅真實物件或商標。

【技術限制（片段會被拉長或縮短去填滿段落）】
- 每個片段係獨立生成、約 ${SHOT_ACTUAL_SECONDS.toFixed(2)} 秒，會被輕微調速（0.69×–1.45×）去拼成該段長度。
- 所以畫面節奏必須**緩慢、連續**：講明「slow continuous camera push in」之類，唔可以有快速剪接或突然切換。

【輸出格式】只輸出 JSON，唔要任何其他文字、唔要 markdown code fence：
{"segments":[{"index":1,"shots":["英文提示詞一","英文提示詞二"]}]}
- segments 數目必須同輸入一樣（${segments.length} 段），index 由 1 開始。
- 每段 shots 數目必須落喺指定範圍內。
- 每條提示詞 15–45 個英文字，具體描述構圖、光線、材質、鏡頭運動。
- 同一段內多條提示詞要係**同一場景嘅連續推進**（唔好三條互不相關），咁樣接住睇先順。`;

const USER = `影片標題：${title}
來源媒體：${sourceName || "（未標明）"}
總長：${totalSeconds.toFixed(2)} 秒，共 ${segments.length} 段。

逐段如下：
${brief}

請輸出 JSON。`;

const extractJson = (s) => {
  const t = String(s).replace(/```json/gi, "```").replace(/```/g, "");
  const i = t.indexOf("{");
  const j = t.lastIndexOf("}");
  if (i < 0 || j <= i) throw new Error(`模型冇交出 JSON：${t.slice(0, 300)}`);
  return JSON.parse(t.slice(i, j + 1));
};

let parsed = null;
let violations = [];
let userMsg = USER;
for (let attempt = 1; attempt <= 3; attempt++) {
  const res = await chat({ system: SYSTEM, user: userMsg, maxTokens: 2200, temperature: attempt === 1 ? 0.8 : 0.5 });
  try {
    parsed = extractJson(res.content);
  } catch (e) {
    violations = [{ where: "整體", reason: String(e.message) }];
    userMsg = `${USER}\n\n上一次回應唔係合法 JSON。${e.message.slice(0, 200)}\n請只輸出 JSON。`;
    continue;
  }
  // 段落時間以 SRT 為準，唔信模型交出嚟嘅數字：模型只提供提示詞。
  for (const seg of parsed.segments ?? []) {
    const real = segments[Number(seg.index) - 1];
    if (real) seg.seconds = real.seconds;
  }
  violations = auditVisualPlan(parsed);
  if (!violations.length) break;
  console.log(`⚠ 第 ${attempt} 次分鏡未過審查，共 ${violations.length} 項：`);
  for (const v of violations.slice(0, 8)) console.log(`   · ${v.where}：${v.reason}`);
  userMsg = `${USER}\n\n上一次嘅輸出違反以下規則，請修正後重新輸出完整 JSON：\n${violations
    .slice(0, 12)
    .map((v) => `- ${v.where}：${v.reason}`)
    .join("\n")}`;
}

if (!parsed || violations.length) {
  console.error("✖ 分鏡計劃未能通過安全審查，已中止（唔會用違規分鏡去生成）。");
  process.exit(1);
}

parsed.base = base;
parsed.title = title;
parsed.generatedAt = new Date().toISOString();
parsed.model = config.llm.model;
parsed.shotSeconds = SHOT_ACTUAL_SECONDS;
parsed.totalSeconds = totalSeconds;
parsed.segments = parsed.segments.map((s, i) => ({
  index: i + 1,
  start: segments[i].start,
  end: segments[i].end,
  seconds: segments[i].seconds,
  cue: segments[i].cue,
  shots: s.shots,
}));

mkdirSync(aiDir, { recursive: true });
writeFileSync(planPath, JSON.stringify(parsed, null, 2), "utf8");

const shotTotal = parsed.segments.reduce((a, s) => a + s.shots.length, 0);
console.log(`✅ 分鏡計劃 → ${planPath}`);
console.log(`   ${parsed.segments.length} 段、${shotTotal} 條片段、覆蓋 ${totalSeconds.toFixed(2)} 秒`);
console.log(`   模型用量：${llmUsage.calls} 次呼叫、輸入 ${llmUsage.inputTokens} tokens、輸出 ${llmUsage.outputTokens} tokens`);
for (const s of parsed.segments) {
  console.log(`   [${s.index}] ${s.start.toFixed(1)}–${s.end.toFixed(1)}s（${s.seconds.toFixed(2)}s，${s.shots.length} 條）`);
  console.log(`       旁白：${s.cue.slice(0, 46)}${s.cue.length > 46 ? "…" : ""}`);
  s.shots.forEach((sh, i) => console.log(`       ${i + 1}. ${sh}`));
}
