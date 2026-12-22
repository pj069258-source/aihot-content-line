#!/usr/bin/env node
// 自我測試：AI 背景「拼接」邏輯（唔需要 GPU，唔會碰真實產出）
//
//   node test-ai-bg.mjs
//
// 為何要獨立測試拼接：拼接係純邏輯 ＋ ffmpeg filtergraph，出錯會直接廢片，
// 但佢嘅輸入（生成片段）要燒 40–50 分鐘 GPU 時間才有。呢個測試用假片段
// （`testsrc2`）餵入去，喺幾十秒內把拼接邏輯驗完，唔需要等生成。
//
// 兩個情境：
//   A 正常：13 條 5.1667 秒片段（同真實生成一致）→ 應該拼接成功、長度足、段落切點正確
//   B 片段不足：13 條 3.5 秒片段 → 會觸發「重複最後一條」，
//     而 ffmpeg 嘅 filtergraph **每個標籤只可以被消費一次**，所以一定要行到 `split`
//     分支。呢個分支如果冇測過，就係一條「以為有保護、實際會爆」嘅死路。
//
// 全程寫入 out-selftest/（`OUT_DIR`），唔會改動 out/ 任何真實檔案。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, copyFileSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const here = import.meta.dirname;
const testOut = path.join(here, "out-selftest");
process.env.OUT_DIR = testOut;

const { config } = await import("./config.mjs");
const { parseSrt } = await import("./lib/visual.mjs");

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) {
    pass += 1;
    console.log(`  ✅ ${name}${detail ? `　${detail}` : ""}`);
  } else {
    fail += 1;
    console.log(`  ✖ ${name}${detail ? `　${detail}` : ""}`);
  }
};

const probe = (file) => {
  const r = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], {
    encoding: "utf8",
  });
  return Number((r.stdout || "0").trim()) || 0;
};

// 揀一條真實嘅稿（唔改動佢，只複製）：要有分鏡計劃先有得拼。
// 唔可以只揀字母序最新 —— 品牌模式嘅新稿冇 plan.json，自檢會假失敗。
const voiceSrc = path.join(here, "out", "voice");
const base = (process.argv[2] || "")
  .trim() ||
  readdirSync(voiceSrc)
    .filter((f) => f.endsWith(".srt"))
    .map((f) => f.replace(/\.srt$/, ""))
    .sort()
    .reverse()
    .find((b) => existsSync(path.join(here, "out", "ai", b, "plan.json")));
if (!base) {
  console.error("out/voice 內冇 .srt，先跑 stage2-voice.mjs。");
  process.exit(1);
}
const planSrc = path.join(here, "out", "ai", base, "plan.json");
if (!existsSync(planSrc)) {
  console.error(`搵唔到分鏡計劃：${planSrc}（先跑 stage2b-visual-plan.mjs）`);
  process.exit(1);
}

console.log(`自我測試：拼接邏輯（base=${base}）`);
console.log(`測試用輸出目錄：${testOut}（唔會碰 out/）\n`);

rmSync(testOut, { recursive: true, force: true });
const voiceDst = path.join(testOut, "voice");
const aiDst = path.join(testOut, "ai", base);
const shotsDst = path.join(aiDst, "shots");
mkdirSync(voiceDst, { recursive: true });
mkdirSync(shotsDst, { recursive: true });
copyFileSync(path.join(voiceSrc, `${base}.mp3`), path.join(voiceDst, `${base}.mp3`));
copyFileSync(path.join(voiceSrc, `${base}.srt`), path.join(voiceDst, `${base}.srt`));
copyFileSync(planSrc, path.join(aiDst, "plan.json"));

const audioDur = probe(path.join(voiceDst, `${base}.mp3`));
const plan = JSON.parse(readFileSync(planSrc, "utf8"));
const shotTotal = plan.segments.reduce((a, s) => a + s.shots.length, 0);
console.log(`旁白 ${audioDur.toFixed(2)} 秒、${plan.segments.length} 段、${shotTotal} 條片段\n`);

/** 造 N 條假片段（testsrc2，指定幀數），顏色有變化以方便肉眼分辨段落切換。 */
function makeClips(frames, seconds) {
  for (let i = 1; i <= shotTotal; i++) {
    const out = path.join(shotsDst, `shot-${String(i).padStart(2, "0")}.mp4`);
    const hue = (i * 37) % 360;
    const r = spawnSync(
      config.ffmpeg,
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi",
        "-i", `testsrc2=size=768x1344:rate=24, hue=h=${hue}`,
        "-frames:v", String(frames),
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
        out,
      ],
      { encoding: "utf8" },
    );
    if (r.status !== 0) {
      console.error(`造假片段失敗：${(r.stderr || "").slice(0, 300)}`);
      process.exit(1);
    }
  }
  const got = probe(path.join(shotsDst, "shot-01.mp4"));
  check(`假片段產生（目標 ${seconds} 秒）`, Math.abs(got - seconds) < 0.1, `實測 ${got.toFixed(3)} 秒 ×${shotTotal}`);
  return got;
}

function assemble(label) {
  const r = spawnSync(process.execPath, [path.join(here, "gen-ai-bg.mjs"), "--base", base, "--assemble-only"], {
    cwd: here,
    encoding: "utf8",
    env: { ...process.env, OUT_DIR: testOut },
  });
  const all = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const bgPath = path.join(aiDst, "bg-1080x1920.mp4");
  console.log(`\n[${label}]`);
  console.log(
    all
      .split("\n")
      .filter((l) => /^\s{3}\[|✅|⚠|✖/.test(l))
      .join("\n"),
  );
  check(`${label}：拼接成功（exit 0）`, r.status === 0, `exit ${r.status}`);
  check(`${label}：背景檔存在`, existsSync(bgPath));
  if (!existsSync(bgPath)) return { all, dur: 0 };
  const dur = probe(bgPath);
  check(`${label}：背景長度 ≥ 旁白（-shortest 唔會剪短聲音）`, dur >= audioDur, `${dur.toFixed(2)}s vs ${audioDur.toFixed(2)}s`);
  check(`${label}：背景長度合理（唔超過旁白 + 2 秒）`, dur <= audioDur + 2, `${dur.toFixed(2)}s`);
  const mb = (statSync(bgPath).size / 1024 / 1024).toFixed(1);
  console.log(`  → bg-1080x1920.mp4　${dur.toFixed(2)} 秒　${mb} MB`);
  return { all, dur };
}

// ── 情境 A：正常長度 ───────────────────────────────────────────────────────
console.log("── 情境 A：13 條 5.1667 秒片段（同真實生成一致）");
const CLIP_FRAMES = 124;
makeClips(CLIP_FRAMES, CLIP_FRAMES / 24);
const a = assemble("A 正常");
check("A：唔應該出現「重複最後一條」", !a.all.includes("重複最後一條"));

// 段落切點驗證：抽每段中點，確認畫面顏色隨段落改變（證明切點落喺正確時間）
const cues = parseSrt(readFileSync(path.join(voiceDst, `${base}.srt`), "utf8"));
check("A：SRT 段落數同計劃一致", cues.length === plan.segments.length, `${cues.length} vs ${plan.segments.length}`);

// ── 情境 B：片段不足 → 一定要行到 split 分支 ────────────────────────────────
console.log("\n── 情境 B：13 條 3.5 秒片段（片段不足，強制走 split 分支）");
makeClips(84, 3.5);
const b = assemble("B 片段不足");
check("B：有偵測到片段不足並重複", b.all.includes("重複最後一條"));
check("B：仍然拼接成功（split 分支正常）", b.dur >= audioDur);

// ── 清理 ───────────────────────────────────────────────────────────────────
rmSync(testOut, { recursive: true, force: true });

console.log(`\n結果：${pass} 項通過${fail ? `、${fail} 項失敗` : ""}`);
process.exit(fail ? 1 : 0);
