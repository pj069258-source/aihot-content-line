#!/usr/bin/env node
// 第 3B 環：分鏡計劃 → ComfyUI 生成 AI 背景片段 → 拼成背景影片
//
//   node gen-ai-bg.mjs --base <base>                  # 生成缺咗嘅片段，然後拼接
//   node gen-ai-bg.mjs --base <base> --max 2          # 今次最多生成 2 條（試水溫）
//   node gen-ai-bg.mjs --base <base> --assemble-only  # 唔生成，只拼接
//   node gen-ai-bg.mjs --base <base> --force          # 全部片段重新生成
//   node gen-ai-bg.mjs --base <base> --gen 768x1344   # 生成解像度（預設豎向 768x1344）
//   node gen-ai-bg.mjs --base <base> --size 1080x1920 # 背景輸出解像度（要同 stage3 一致）
//
// 產出：out/ai/<base>/shots/shot-NN.mp4（個別片段，可斷點續跑）
//       out/ai/<base>/bg-<W>x<H>.mp4（拼好嘅背景，長度＝旁白長度＋0.75 秒）
//
// 為何背景要做得比旁白長少少：stage3 用 `-shortest` 收尾，如果背景短過旁白，
// **`-shortest` 會反過來剪短聲音**（輸出以最短嘅輸入為準），變成尾句被食。
// 所以寧可長 0.75 秒，由 `-shortest` 喺旁白結束嗰刻切走。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";
import { comfyStats, ensureHeadroom, download, filesOf, freeVram, queueState, submit, waitFor } from "./lib/comfy.mjs";
import {
  SHOT_ACTUAL_SECONDS,
  SHOT_FRAMES,
  STRETCH_MAX,
  STRETCH_MIN,
  aiDirOf,
  auditVisualPlan,
  bgFileOf,
  composeShotPrompt,
  parseSrt,
  segmentsFromSrt,
  shotFileOf,
  shotWorkflow,
} from "./lib/visual.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const base = arg("base", null);
if (!base) {
  console.error("要指定 --base <檔名不含副檔>");
  process.exit(1);
}
const size = arg("size", "1080x1920");
const [W, H] = size.split("x").map(Number);
const gen = arg("gen", "768x1344");
const [GW, GH] = gen.split("x").map(Number);
if (!W || !H || !GW || !GH) {
  console.error("--size／--gen 格式應為 闊x高");
  process.exit(1);
}
const maxShots = Number(arg("max", "0"));
const assembleOnly = flag("assemble-only");

const aiDir = aiDirOf(base);
const shotsDir = path.join(aiDir, "shots");
const planPath = path.join(aiDir, "plan.json");
const srtPath = path.join(config.outDir, "voice", `${base}.srt`);
const mp3Path = path.join(config.outDir, "voice", `${base}.mp3`);
const bgPath = bgFileOf(base, W, H);

if (!existsSync(planPath)) {
  console.error(`搵唔到分鏡計劃：${planPath}\n先跑：node stage2b-visual-plan.mjs --base ${base}`);
  process.exit(1);
}
if (!existsSync(mp3Path)) {
  console.error(`搵唔到旁白：${mp3Path}`);
  process.exit(1);
}

const plan = JSON.parse(readFileSync(planPath, "utf8"));
const violations = auditVisualPlan(plan);
if (violations.length) {
  console.error("✖ 分鏡計劃未過安全審查，唔會生成：");
  for (const v of violations) console.error(`   · ${v.where}：${v.reason}`);
  process.exit(1);
}

const probe = (file) => {
  const r = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], {
    encoding: "utf8",
  });
  return Number((r.stdout || "0").trim()) || 0;
};
const audioDur = probe(mp3Path);
if (audioDur <= 0) {
  console.error(`量唔到旁白長度：${mp3Path}`);
  process.exit(1);
}

// 段落時間以 SRT 為準（分鏡計劃只提供提示詞），最後一段延伸到旁白真正結束。
const cues = parseSrt(readFileSync(srtPath, "utf8"));
const segs = segmentsFromSrt(cues, audioDur);
if (segs.length !== plan.segments.length) {
  console.error(`段落數目唔一致：SRT ${segs.length} 段、計劃 ${plan.segments.length} 段。請重跑 stage2b（--force）。`);
  process.exit(1);
}

/** 攤平成生成清單：全局索引 → （段落、段內次序、提示詞、檔案）。 */
const shotList = [];
for (const seg of plan.segments) {
  const real = segs[seg.index - 1];
  seg.shots.forEach((prompt, i) => {
    shotList.push({ n: shotList.length + 1, segIndex: seg.index, inSeg: i + 1, prompt, file: shotFileOf(base, shotList.length + 1) });
  });
}
// 最後一段要多 0.75 秒（見檔頭說明）
segs[segs.length - 1].seconds += 0.75;
segs[segs.length - 1].end += 0.75;

const needGenerate = shotList.filter((s) => flag("force") || !existsSync(s.file) || statSync(s.file).size === 0);
console.log(`分鏡計劃：${plan.segments.length} 段、${shotList.length} 條片段`);
console.log(`旁白長度：${audioDur.toFixed(2)} 秒　背景目標：${(audioDur + 0.75).toFixed(2)} 秒`);
console.log(`生成解像度：${GW}x${GH}（${SHOT_FRAMES} 幀／${SHOT_ACTUAL_SECONDS.toFixed(2)} 秒）　背景輸出：${W}x${H}`);
console.log(`片段進度：已有 ${shotList.length - needGenerate.length}／${shotList.length}，欠 ${needGenerate.length} 條`);

// ── 生成 ───────────────────────────────────────────────────────────────────
if (!assembleOnly && needGenerate.length) {
  try {
    const st = await comfyStats();
    console.log(`ComfyUI：在線，可用 VRAM ${st.vramFreeGb}／${st.vramTotalGb} GB`);
  } catch (e) {
    console.error(`✖ 連唔到本機 ComfyUI（${e.message}）。請先啟動 ComfyUI（127.0.0.1:8188）。`);
    process.exit(1);
  }
  // H3 同本機語言模型唔可以同時常駐（H3 峰值實測 42.8 GB）。
  await freeVram();
  await new Promise((r) => setTimeout(r, 3000));

  const queue = maxShots > 0 ? needGenerate.slice(0, maxShots) : needGenerate;
  if (maxShots > 0 && queue.length < needGenerate.length) {
    console.log(`--max ${maxShots}：今次只生成 ${queue.length} 條，其餘留待下次（會自動續跑）`);
  }

  const durations = [];
  let done = 0;
  for (const shot of queue) {
    const t0 = Date.now();
    const eta =
      durations.length > 0
        ? `　預計剩餘 ${Math.round(((durations.reduce((a, b) => a + b, 0) / durations.length) * (queue.length - done)) / 60)} 分鐘`
        : "";
    console.log(`\n▶ ${shot.n}/${shotList.length}（第 ${shot.segIndex} 段之 ${shot.inSeg}）${eta}`);
    console.log(`   提示詞：${shot.prompt}`);
    try {
      // 每條片段前查顯存／內存，唔夠就先卸載模型（連續生成會攬住記憶體）。
      const st = await ensureHeadroom({ minVramGb: 10, minRamGb: 6 });
      if (st.vramFreeGb < 10 || st.ramFreeGb < 6) {
        throw new Error(`記憶體不足：VRAM 空 ${st.vramFreeGb} GB、內存空 ${st.ramFreeGb} GB（卸載後仍未達標），中止以免 OOM`);
      }
      const seed = Math.abs(Math.round(Math.sin(shot.n * 12.9898 + base.length) * 1e9)) % 2147483647;
      const wf = shotWorkflow({
        prompt: composeShotPrompt(shot.prompt),
        width: GW,
        height: GH,
        frames: SHOT_FRAMES,
        seed,
        prefix: `video/aibg-${base}-${String(shot.n).padStart(2, "0")}`,
      });
      const id = await submit(wf);
      let lastLog = 0;
      const entry = await waitFor(id, {
        onTick: ({ elapsedMs, running, pending }) => {
          if (elapsedMs - lastLog < 45000) return;
          lastLog = elapsedMs;
          console.log(`   … ${Math.round(elapsedMs / 1000)} 秒（執行中 ${running}、排隊 ${pending}）`);
        },
      });
      const files = filesOf(entry).filter((f) => /\.(mp4|webm|mkv|mov)$/i.test(f.filename));
      const pick = files[0] ?? filesOf(entry)[0];
      if (!pick) throw new Error("工作完成但搵唔到輸出檔案");
      mkdirSync(shotsDir, { recursive: true });
      writeFileSync(shot.file, await download(pick));
      const secs = (Date.now() - t0) / 1000;
      durations.push(secs);
      done += 1;
      console.log(`   ✅ 完成，耗時 ${(secs / 60).toFixed(1)} 分鐘 → ${path.basename(shot.file)}`);
    } catch (e) {
      console.error(`   ✖ 生成失敗：${e.message}`);
      console.error("   （已生成嘅片段保留，下次執行會自動續跑；唔會用失敗片段拼接。）");
      process.exit(1);
    }
  }
} else if (!assembleOnly) {
  console.log("冇欠片段，直接拼接。");
}

// ── 拼接 ───────────────────────────────────────────────────────────────────
const missing = shotList.filter((s) => !existsSync(s.file) || statSync(s.file).size === 0);
if (missing.length) {
  console.error(`✖ 仲欠 ${missing.length} 條片段（例：${path.basename(missing[0].file)}），未能拼接。`);
  console.error(`  再跑一次：node gen-ai-bg.mjs --base ${base}`);
  process.exit(1);
}

const inputs = [];
const filters = [];
shotList.forEach((s, i) => {
  inputs.push("-i", s.file);
  filters.push(
    `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=30,setsar=1[g${i}]`,
  );
});

let cursor = 0;
const layout = [];
for (const seg of plan.segments) {
  const seconds = segs[seg.index - 1].seconds;
  let files = shotList.slice(cursor, cursor + seg.shots.length);
  cursor += seg.shots.length;

  // 片段總長同段落長度對唔上就用調速解決。可接受範圍係硬性嘅：
  // 太慢會似定格、太快會似快鏡，兩者都唔得。唔夠片就重複最後一條（並記錄）。
  let f = 1;
  let duplicated = false;
  for (let guard = 0; guard < 8; guard++) {
    const total = files.reduce((a, s) => a + (probe(s.file) || SHOT_ACTUAL_SECONDS), 0);
    f = seconds / total;
    if (f > STRETCH_MAX) {
      files = [...files, files[files.length - 1]];
      duplicated = true;
      continue;
    }
    if (f < STRETCH_MIN && files.length > 1) {
      files = files.slice(0, -1);
      continue;
    }
    break;
  }
  if (duplicated) console.log(`⚠ 第 ${seg.index} 段片段不足，已重複最後一條（建議為該段加一條提示詞後重跑 stage2b --force）`);
  layout.push({ seg, seconds, f, idx: files.map((s) => shotList.indexOf(s)) });
}

/**
 * ffmpeg 嘅 filtergraph 每個輸出標籤**只可以被消費一次**。
 * 片段不足而要重複用同一條嗰陣，唔可以就咁寫兩次 `[g3]`（會直接失敗），
 * 一定要先 `split` 出多個標籤。呢個係實作時發現嘅坑，唔係理論問題。
 */
const uses = new Map();
for (const L of layout) for (const i of L.idx) uses.set(i, (uses.get(i) ?? 0) + 1);
for (const [i, n] of uses) {
  if (n > 1) filters.push(`[g${i}]split=${n}${Array.from({ length: n }, (_, k) => `[g${i}_${k}]`).join("")}`);
}
const taken = new Map();
const labelFor = (i) => {
  if ((uses.get(i) ?? 0) === 1) return `g${i}`;
  const k = taken.get(i) ?? 0;
  taken.set(i, k + 1);
  return `g${i}_${k}`;
};

const segLabels = [];
for (const L of layout) {
  const cLabel = `c${L.seg.index}`;
  const vLabel = `v${L.seg.index}`;
  filters.push(`${L.idx.map((i) => `[${labelFor(i)}]`).join("")}concat=n=${L.idx.length}:v=1:a=0[${cLabel}]`);
  filters.push(
    `[${cLabel}]setpts=PTS*${L.f.toFixed(5)},trim=duration=${L.seconds.toFixed(3)},setpts=PTS-STARTPTS,fps=30[${vLabel}]`,
  );
  segLabels.push(`[${vLabel}]`);
  console.log(
    `   [${L.seg.index}] ${L.seconds.toFixed(2)}s ← ${L.idx.length} 條（調速 ${L.f.toFixed(3)}×${L.f > 1 ? " 慢" : " 快"}）`,
  );
}
filters.push(`${segLabels.join("")}concat=n=${layout.length}:v=1:a=0,format=yuv420p[bg]`);

const args = [
  "-hide_banner", "-loglevel", "error", "-y",
  ...inputs,
  "-filter_complex", filters.join(";"),
  "-map", "[bg]",
  "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-r", "30",
  "-movflags", "+faststart", "-an",
  bgPath,
];
console.log(`\n拼接 ${shotList.length} 條片段 → ${bgPath}`);
const r = spawnSync(config.ffmpeg, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (r.status !== 0 || !existsSync(bgPath)) {
  console.error("✖ ffmpeg 拼接失敗：");
  console.error((r.stderr || r.error || "（冇訊息）").toString().split("\n").slice(-6).join("\n").slice(0, 1200));
  process.exit(1);
}

const bgDur = probe(bgPath);
const mb = (statSync(bgPath).size / 1024 / 1024).toFixed(1);
console.log(`✅ 背景完成：${bgPath}`);
console.log(`   ${W}x${H}　${bgDur.toFixed(2)} 秒（旁白 ${audioDur.toFixed(2)} 秒）　${mb} MB`);
if (bgDur < audioDur) {
  console.error(`✖ 背景短過旁白 ${(audioDur - bgDur).toFixed(2)} 秒 —— stage3 嘅 -shortest 會剪短聲音，唔可以用。`);
  process.exit(1);
}
console.log(`   下一步：node stage3-video.mjs --bg ai --base ${base}`);
