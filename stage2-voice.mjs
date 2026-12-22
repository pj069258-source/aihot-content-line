#!/usr/bin/env node
// 第 2 環：口播稿 .txt → 粵語配音 mp3 + 字幕 srt（edge-tts，免費雲端）
//
//   node stage2-voice.mjs                    # out/ 全部 .txt
//   node stage2-voice.mjs --limit 2          # 最新 2 條
//   node stage2-voice.mjs --voice zh-HK-HiuMaanNeural
//   node stage2-voice.mjs --file out/xxx.txt
//
// 產出在 out/voice/：<同名>.mp3、<同名>.srt，另附 duration.json 記錄實測長度。
// edge-tts 會一併輸出逐句字幕，斷句貼合語音，唔需要自己估時間軸。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const limit = Number(arg("limit", "0"));
const voice = arg("voice", config.tts.voice);
// --base 可傳逗號分隔清單：由 make.mjs 傳入，確保各階段做同一批稿
const onlyArg = arg("base", null);
const only = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;

const voiceDir = path.join(config.outDir, "voice");
mkdirSync(voiceDir, { recursive: true });

/**
 * 臨時檔嘅名字尾。第三／第五階段會把 drawtext 用嘅文字寫成檔案，
 * 正常係寫入 `out/.tmp/`（見該兩階段嘅 tmpDir）。但如果佢哋一旦出現喺 `out/` 根目錄，
 * 就會被當成口播稿配音。實測踩過：一次（寫錯路徑嘅）還原程序把 8 個臨時檔寫咗入根目錄，
 * 於是 `out/` 嘅 .txt 由 14 個變成 22 個 —— 呢個過濾器就係防呢種事。
 */
const TEMP_SUFFIX = /-(note|title|thumb-title|thumb-source|card-title|card-body|card-kick|card-foot)$/;
const allTxt = readdirSync(config.outDir).filter((f) => f.endsWith(".txt"));
const isScript = (f) => !TEMP_SUFFIX.test(f.replace(/\.txt$/, ""));
const skippedTemp = allTxt.filter((f) => !isScript(f));
let files = allTxt.filter(isScript).sort();
if (only) files = files.filter((f) => only.has(f.replace(/\.txt$/, "")));
if (limit > 0) files = files.slice(0, limit);

// --check：只列出今次會做邊幾條，唔做任何嘢（令「揀檔」可被驗證）
if (process.argv.includes("--check")) {
  console.log(`out/ 內 .txt：${allTxt.length} 個　其中口播稿 ${allTxt.length - skippedTemp.length} 個、臨時檔 ${skippedTemp.length} 個（已略過）`);
  if (skippedTemp.length) console.log(`  略過：${skippedTemp.join("、")}`);
  console.log(`今次會做 ${files.length} 條：`);
  files.forEach((f) => console.log(`  ${f}`));
  process.exit(0);
}

if (!files.length) {
  console.log("out/ 內冇 .txt 口播稿。");
  process.exit(0);
}
if (skippedTemp.length) console.log(`（略過 ${skippedTemp.length} 個臨時檔：${skippedTemp.join("、")}）`);

const expected = Math.round((config.tts.targetSeconds / 60) * config.tts.charsPerMinute);
console.log(`聲音：${voice}　預設目標 ${config.tts.targetSeconds} 秒 ≈ ${expected} 字（實測 ${config.tts.charsPerMinute} 字/分）\n`);

/** 每條稿可以有自己嘅目標秒數（匯總稿通常長啲）；由 .md 標頭讀，冇就用預設。 */
function targetSecondsOf(base) {
  try {
    const md = readFileSync(path.join(config.outDir, `${base}.md`), "utf8");
    const m = /目標\s+(\d+)\s*秒/.exec(md.slice(0, 600));
    return m ? Number(m[1]) : config.tts.targetSeconds;
  } catch {
    return config.tts.targetSeconds;
  }
}

/**
 * 讀入現有記錄再更新 —— **唔可以每次覆寫成個檔案**。
 * 實測踩過：只跑一條（`--base`）會清走其餘 13 條記錄，令覆核台嘅「口播」欄全部變成「—」，
 * 而覆核台正正係叫你判斷「口播內容有冇同原文矛盾」嘅地方 —— 少咗呢欄就少咗把關。
 */
const durationFile = path.join(voiceDir, "duration.json");
const durations = (() => {
  try {
    const prev = JSON.parse(readFileSync(durationFile, "utf8"));
    return prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {};
  } catch {
    return {};
  }
})();
let made = 0;
// 唔可以漏咗呢個：下面失敗嗰陣會 `failed += 1`，而結尾嘅統計一定要引用佢。
// 實測踩過：改上面 duration.json 做合併時漏咗呢行，之後所有增量跑都跳過本階段，
// 所以直到真嘅要配一條新稿（匯總稿）才爆 `ReferenceError: failed is not defined`
// —— 配音已經生成好，但行程 exit 1，令影片／卡片／封包全部唔會做。
let failed = 0;
for (const f of files) {
  const base = f.replace(/\.txt$/, "");
  const src = path.join(config.outDir, f);
  const mp3 = path.join(voiceDir, `${base}.mp3`);
  const srt = path.join(voiceDir, `${base}.srt`);
  const chars = readFileSync(src, "utf8").replace(/\s/g, "").length;
  const tgt = targetSecondsOf(base);

  const r = spawnSync(config.tts.python, ["-m", "edge_tts", "--voice", voice, "--file", src, "--write-media", mp3, "--write-subtitles", srt], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0 || !existsSync(mp3)) {
    failed += 1;
    console.log(`✖ ${base}`);
    console.log(`   ${(r.stderr || r.error || "edge-tts 失敗").toString().slice(0, 200)}`);
    continue;
  }
  const probe = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp3], { encoding: "utf8" });
  const dur = Number((probe.stdout || "0").trim()) || 0;
  const cues = readFileSync(srt, "utf8").split(/\r?\n/).filter((l) => l.includes("-->")).length;
  durations[base] = { voice, chars, seconds: Number(dur.toFixed(2)), charsPerMinute: Math.round(chars / (dur / 60)), cues, targetSeconds: tgt };
  made += 1;

  const delta = dur - tgt;
  const flag = Math.abs(delta) <= Math.max(8, tgt * 0.12) ? "✅" : delta > 0 ? "⚠ 偏長" : "⚠ 偏短";
  console.log(`${flag} ${base}`);
  console.log(`   ${chars} 字 → ${dur.toFixed(1)} 秒（${durations[base].charsPerMinute} 字/分）｜字幕 ${cues} 條｜目標 ${tgt}s（差 ${delta > 0 ? "+" : ""}${delta.toFixed(1)}s）`);
}

// 順手清走已經冇 mp3 嘅舊記錄（換名或刪稿後唔應該留低孤兒記錄）
let pruned = 0;
for (const k of Object.keys(durations)) {
  if (!existsSync(path.join(voiceDir, `${k}.mp3`))) {
    delete durations[k];
    pruned += 1;
  }
}

writeFileSync(durationFile, JSON.stringify(durations, null, 2), "utf8");
console.log(
  `\n完成 ${made} 條${failed ? `、失敗 ${failed} 條` : ""}${pruned ? `、清走孤兒記錄 ${pruned} 條` : ""}` +
    `　｜　記錄檔現有 ${Object.keys(durations).length} 條 → ${voiceDir}`,
);
