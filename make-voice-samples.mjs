#!/usr/bin/env node
// 產生聲音樣本：同一段文字、唔同把聲，**響度統一到出片標準**。
//
//   node make-voice-samples.mjs
//   node make-voice-samples.mjs --text out/2026-10-07-roundup.txt
//   node make-voice-samples.mjs --voices zh-HK-WanLungNeural,zh-HK-HiuMaanNeural
//   node make-voice-samples.mjs --rate -10   # 全部加同一個語速（預設唔加）
//
// 為何要統一次響度：原本嘅樣本係**未正規化嘅原始 TTS**（實測 -19.3 ～ -21.5 LUFS），
// 而實際出街嘅片係 -14 LUFS。後果有兩個：
//   1. 三把聲差 2.2 dB —— 大聲嗰把會聽落「好啲」，係有偏差嘅比較；
//   2. 用戶聽到嘅唔係成品音量（差 7 dB）。
// 所以樣本同出片一定要用同一套標準（lib/audio.mjs）。
//
// 三把聲讀**同一段文字**，所以時長差別直接反映語速 —— 亦係揀聲時要知道嘅事
// （例如慢嗰把會令 60 秒嘅稿變成 80 秒）。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";
import { LOUDNESS, measureLoudness, normalizeAudio } from "./lib/audio.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}

/** 預設三把聲。檔名同 review-page.mjs 嘅連結一致（改名就要重建覆核頁）。 */
const DEFAULT_VOICES = [
  { label: "男聲-WanLung", voice: "zh-HK-WanLungNeural" },
  { label: "女聲-HiuMaan", voice: "zh-HK-HiuMaanNeural" },
  { label: "女聲-HiuGaai", voice: "zh-HK-HiuGaaiNeural" },
];

const voicesArg = arg("voices", null);
const voices = voicesArg
  ? voicesArg.split(",").map((v) => {
      const t = v.trim();
      const found = DEFAULT_VOICES.find((d) => d.voice === t || d.label === t);
      return found ?? { label: t.replace(/^zh-HK-|Neural$/g, ""), voice: t };
    })
  : DEFAULT_VOICES;
const rate = arg("rate", null);

const outDir = config.outDir;
const sampleDir = path.join(outDir, "voice-samples");
mkdirSync(sampleDir, { recursive: true });

/** 揀一段真實稿做樣本文字（同一段文字才可以公平比較）。 */
function pickText() {
  const explicit = arg("text", null);
  if (explicit) {
    if (!existsSync(explicit)) {
      console.error(`✖ 搵唔到 --text 指定嘅檔案：${explicit}`);
      process.exit(1);
    }
    return { file: explicit, text: readFileSync(explicit, "utf8") };
  }
  const files = readdirSync(outDir)
    .filter((f) => f.endsWith(".txt"))
    .map((f) => ({ f, chars: readFileSync(path.join(outDir, f), "utf8").replace(/\s/g, "").length }))
    .sort((a, b) => a.chars - b.chars);
  if (!files.length) {
    console.error("✖ out/ 內冇口播稿 .txt，先用 --text 指定文字。");
    process.exit(1);
  }
  const pick = files[0];
  return { file: path.join(outDir, pick.f), text: readFileSync(path.join(outDir, pick.f), "utf8") };
}

const { file: textFile, text } = pickText();
const chars = text.replace(/\s/g, "").length;
const target = config.tts.targetSeconds;

console.log(`\n=== 聲音樣本　${new Date().toISOString()} ===\n`);
console.log(`樣本文字：${path.basename(textFile)}（${chars} 字）`);
console.log(`響度標準：I=${LOUDNESS.I} LUFS、TP=${LOUDNESS.TP} dBTP（同出片完全一樣）`);
console.log(`語速：${rate ? `${rate}%` : "各聲預設"}　把數：${voices.length}\n`);

// 先清走舊樣本，避免「舊檔未被覆蓋」而令覆核頁顯示唔存在嘅把聲
for (const f of readdirSync(sampleDir).filter((f) => f.endsWith(".mp3"))) rmSync(path.join(sampleDir, f));

const rows = [];
let failed = 0;
for (const v of voices) {
  const raw = path.join(sampleDir, `.raw-${v.voice}.mp3`);
  const out = path.join(sampleDir, `${v.label}.mp3`);
  const ttsArgs = ["-m", "edge_tts", "--voice", v.voice, "--file", textFile, "--write-media", raw];
  if (rate) ttsArgs.push("--rate", `${rate}%`);
  const r = spawnSync(config.tts.python, ttsArgs, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
  });
  if (r.status !== 0 || !existsSync(raw)) {
    failed += 1;
    console.log(`✖ ${v.label}\n   ${(r.stderr || r.error || "edge-tts 失敗").toString().slice(0, 200)}`);
    continue;
  }
  const before = measureLoudness(raw);
  const { ok, filter } = normalizeAudio(raw, out);
  rmSync(raw, { force: true });
  if (!ok || !filter) {
    failed += 1;
    console.log(`✖ ${v.label}：響度正規化失敗${filter ? "" : "（建立 filter 失敗）"}`);
    continue;
  }
  const after = measureLoudness(out);
  const probe = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { encoding: "utf8" });
  const seconds = Number((probe.stdout || "0").trim()) || 0;
  rows.push({
    label: v.label,
    voice: v.voice,
    seconds,
    cpm: Math.round(chars / (seconds / 60)),
    before: before.integrated,
    after: after.integrated,
    tp: after.truePeak,
    loudOk: after.integrated !== null && Math.abs(after.integrated - LOUDNESS.I) <= 1.5,
    peakOk: after.truePeak !== null && after.truePeak <= LOUDNESS.TP + 0.5,
  });
  console.log(`✅ ${v.label}　${seconds.toFixed(1)} 秒　${rows[rows.length - 1].cpm} 字/分　${before.integrated} → ${after.integrated} LUFS`);
}

if (!rows.length) {
  console.error("\n✖ 冇任何樣本成功產生。");
  process.exit(1);
}

// 對照表寫入檔案，令用戶可以睇數字而唔止靠耳聽
const baseline = config.tts.charsPerMinute;
const table = [
  `聲音樣本對照（${new Date().toISOString()}）`,
  ``,
  `樣本文字：${path.basename(textFile)}（${chars} 字）`,
  `響度：全部統一到 I=${LOUDNESS.I} LUFS、TP≤${LOUDNESS.TP} dBTP —— 同實際出片完全一樣，`,
  `      所以比較唔會因為大細聲而有偏差。`,
  ``,
  `| 把聲 | 時長 | 實測語速 | 原聲 → 正規化後 | True Peak | 達 ${target} 秒所需字數 |`,
  `|---|---|---|---|---|---|`,
  ...rows.map(
    (r) =>
      `| ${r.label} | ${r.seconds.toFixed(1)} 秒 | ${r.cpm} 字/分 | ${r.before} → **${r.after}** LUFS | ${r.tp} dBFS | ` +
      `約 ${Math.round((target / 60) * r.cpm)} 字${Math.abs(r.cpm - baseline) > baseline * 0.07 ? `（現時設定係 ${baseline} 字/分 ⚠ 差得遠）` : ""} |`,
  ),
  ``,
  `（最後一欄：用呢把聲讀到剛好 ${target} 秒，稿應該寫幾長。`,
  `  現時 config.mjs 嘅 tts.charsPerMinute = ${baseline}。如果換一把語速差得遠嘅聲，`,
  `  就要同步改呢個數字，否則所有稿都會偏長或偏短。）`,
  ``,
  `重新產生：node make-voice-samples.mjs`,
].join("\n");
writeFileSync(path.join(sampleDir, "對照表.md"), table, "utf8");

console.log(`\n樣本：${rows.length} 個　失敗：${failed} 個`);
console.log(`響度全部達標：${rows.every((r) => r.loudOk && r.peakOk) ? "✅" : "❌"}`);
console.log(`對照表：out/voice-samples/對照表.md`);
console.log(`\n接落去：改 config.mjs 嘅 tts.voice，再 node make.mjs --limit N --new-only\n`);
process.exit(failed ? 1 : 0);
