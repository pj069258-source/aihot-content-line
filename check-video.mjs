#!/usr/bin/env node
// 影片 QA：機械驗證每一條字幕真嘅出現在畫面上（唔靠肉眼抽查）。
//
//   node check-video.mjs                 # 檢查 out/video 全部
//   node check-video.mjs --base <檔名不含副檔>
//
// 原理：把畫面壓成 1 像素闊、原高的「逐行白像素比例」剖面（白字加黑邊、深色背景），
// 然後：
//   1. **用「字幕格 − 無字幕格」嘅差異剖面搵字幕帶**，唔係直接掃白像素。
//   2. 逐條字幕量「相對基線嘅多出白像素」，低於門檻即報警。
//   3. **量字幕帶嘅背景亮度，換算白字對比度**（要求 ≥4.5:1）。
//   4. 量 stream 時長：影片唔應該長過聲音，否則尾部係「只有畫面冇聲」嘅凍結格。
//   5. 直式片驗平台安全區：Shorts 喺手機播放時底部約 420px 會被 YouTube 自己嘅
//      UI（影片標題片段／頻道名）蓋住。字幕帶若落入覆蓋區就會被遮 ——
//      連帶排喺字幕之下嘅 AI 披露都睇唔到，即標識義務有實質缺口。
//
// ── 為何要改成「基線相減」（2026-10-11 實測踩到）
// 舊版直接掃「邊行有白像素」去搵字幕帶，再用「片頭應該冇白像素」做陰性對照。
// 呢個假設喺**純色／漸變背景**成立，但**虛擬主播模式下唔成立** ——
// 主播自己嘅臉、眼白、淺色衫、高光本身就係白像素：
//   · 字幕帶被誤判成 y=908..1337（實際字幕只喺 ~1180..1322）
//   · 陰性對照量到 3.444%（全部嚟自主播），於是整條片被判失敗
// 但實測同一條片字幕帶嘅 YLOW 只有 3–15／255，對比度 9.6:1–17:1，完全冇問題。
// 即係**檢查器方法錯，唔係片錯** —— 唔可以調門檻蒙混過去，要改量度方法。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const baseArg = arg("base", null);
const only = baseArg ? new Set(baseArg.split(",").map((s) => s.trim())) : null;

const videoDir = path.join(config.outDir, "video");
const voiceDir = path.join(config.outDir, "voice");
const THRESHOLD = 0.003; // 相對基線多出 0.3% 白像素 = 有文字（兩行短句實測 0.37%，冇字幕 0.00%）
/**
 * 直式片嘅底部安全線（像素）。YouTube Shorts 喺手機播放時底部約 420px 被平台 UI 覆蓋；
 * 呢度用 340 做關卡門檻（比 420 寬鬆），因為字幕帶量度本身有 ±25px 內距，
 * 而且門檻太貼會令正常排版誤報。
 */
const SAFE_BOTTOM = 340;
/** 白字對深色背景嘅最低對比度（WCAG AA 對大字要求 3:1，我哋要求 4.5:1 留餘裕）。 */
const MIN_CONTRAST = 4.5;

function probeSize(file) {
  const r = spawnSync(config.ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" });
  const [w, h] = (r.stdout || "").trim().split(",").map(Number);
  return { w, h };
}

/** 個別 stream 時長（秒）。 */
function probeStreamDur(file, kind) {
  const r = spawnSync(
    config.ffprobe,
    ["-v", "error", "-select_streams", `${kind}:0`, "-show_entries", "stream=duration", "-of", "csv=p=0", file],
    { encoding: "utf8" },
  );
  return Number((r.stdout || "0").trim().split("\n")[0]) || 0;
}

function parseSrt(srt) {
  const cues = [];
  for (const block of srt.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l) => l.trim());
    const ti = lines.findIndex((l) => l.includes("-->"));
    if (ti < 0) continue;
    const toSec = (t) => {
      const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(t.trim());
      return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : null;
    };
    const [a, b] = lines[ti].split("-->");
    const start = toSec(a);
    const end = toSec(b);
    if (start !== null && end !== null) cues.push({ start, end });
  }
  return cues;
}

/** 逐行白像素比例：把畫面壓成 1 x H，每個 byte = 該行白像素比例 x 255。 */
function rowProfile(file, t, h) {
  const r = spawnSync(
    config.ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-ss", String(t), "-i", file, "-frames:v", "1",
      "-vf", `format=gray,lut=y='if(gt(val,170),255,0)',scale=1:${h}`, "-f", "rawvideo", "-"],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  return r.stdout ?? Buffer.alloc(0);
}

/**
 * 由動態範圍剖面搵字幕帶。
 *
 * 判別條件（兩者同時成立）：
 *   1. **動態範圍夠大**（`range >= 20`）：字幕出現／消失會令該行白像素大幅擺動。
 *   2. **有時完全冇白像素**（`rowMin <= 8`）：呢個係字幕行同「主播臉部行」嘅關鍵分別 ——
 *      主播塊臉長期有白像素，所以 rowMin 唔會接近 0；字幕行喺冇字幕嗰刻就係 0。
 *
 * 為何唔可以只靠條件 1：主播擺頭亦會產生動態範圍，實測會令字幕帶由
 * ~1210..1322 誤擴到 647..1337 —— 帶太闊會稀釋「多出白像素」嘅比例。
 * 為何唔可以只靠「連續區段」（第一版）：會窄到只圈一行，令單行字幕跌出範圍，
 * 實測 15 條片有 8 條被誤判成「量唔到文字」。
 */
function findBandFromDiff(range, rowMin, h) {
  const lo = Math.floor(h * 0.35);
  let top = -1;
  let bottom = -1;
  let peakV = 0;
  for (let y = lo; y < Math.min(h, range.length); y++) {
    if (range[y] >= 20 && rowMin[y] <= 8) {
      if (top < 0) top = y;
      bottom = y;
      if (range[y] > peakV) peakV = range[y];
    }
  }
  if (top < 0 || peakV < 12) return null;
  const pad = 25;
  return { top: Math.max(0, top - pad), bottom: Math.min(h, bottom + pad), peakRange: peakV };
}

/**
 * 在指定行範圍內量「相對基線多出嘅白像素比例」。
 * 量整個帶（唔好只量動態範圍峰值行）：三行字幕嘅峰值行係上面／下面
 * 嗰兩行，兩行短字幕只佔中間行，收窄後會量到 0.00% —— 實測誤判。
 * 兩行短句喺 220 行帶入面會被稀釋到約 0.37%，真係冇字幕係 0.00%，
 * 所以門檻用 0.3%（見 THRESHOLD），唔係 0.5%。
 */
function excessInBand(profile, baseline, band) {
  let sum = 0;
  let n = 0;
  for (let y = band.top; y < band.bottom && y < profile.length; y++) {
    sum += Math.max(0, profile[y] - (baseline[y] ?? 0));
    n += 1;
  }
  return n ? sum / (n * 255) : 0;
}

/** 量指定行範圍嘅亮度分位數（用嚟算對比度）。 */
function bandLuma(file, t, band) {
  const hh = Math.max(1, band.bottom - band.top);
  const r = spawnSync(
    config.ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-ss", String(t), "-i", file, "-frames:v", "1",
      "-vf", `crop=iw:${hh}:0:${band.top},signalstats,metadata=print:file=-`, "-f", "null", "-"],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  /**
   * `metadata=print:file=-` 係寫去 **stdout**，唔係 stderr。
   * 實測踩過：只讀 `r.stderr` 會永遠攞到 null，於是對比度「量唔到」——
   * 而如果程式碼寫成「量唔到就當過」，就會變成靜靜地放行。所以要兩邊都收。
   */
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const g = (k) => {
    const m = new RegExp(`lavfi\\.signalstats\\.${k}=([\\d.]+)`).exec(out);
    return m ? Number(m[1]) : null;
  };
  return { ylow: g("YLOW"), yavg: g("YAVG"), yhigh: g("YHIGH") };
}

/** 白字（Y≈255）對背景（以 YLOW 估算）嘅 WCAG 對比度。 */
function contrastOf(ylow) {
  if (ylow === null) return null;
  const lBg = ylow / 255;
  return 1.05 / (lBg + 0.05);
}

let bases = existsSync(videoDir) ? readdirSync(videoDir).filter((f) => f.endsWith(".mp4")).map((f) => f.replace(/\.mp4$/, "")).sort() : [];
if (only) bases = bases.filter((b) => only.has(b));
if (!bases.length) {
  console.log("out/video 內冇 mp4。");
  process.exit(0);
}

console.log(`\n=== 影片字幕 QA　${new Date().toISOString()} ===`);
let bad = 0;
for (const base of bases) {
  const mp4 = path.join(videoDir, `${base}.mp4`);
  const srt = path.join(voiceDir, `${base}.srt`);
  if (!existsSync(srt)) {
    console.log(`\n⚠️  ${base}：冇對應 .srt，跳過`);
    continue;
  }
  const { w, h } = probeSize(mp4);
  const cues = parseSrt(readFileSync(srt, "utf8"));
  if (!cues.length) {
    console.log(`\n❌ ${base}：.srt 冇有效字幕`);
    bad += 1;
    continue;
  }

  // 1) 逐行時序基線：抽多格，逐行取最小值。
  //    字幕只喺部分時間出現，所以「逐行最小值」就係嗰行嘅背景；
  //    字幕出現嘅行會有「大嘅最大值 − 細嘅最小值」＝高動態範圍。
  //    咁樣比「單一格做基線」穩健得多 —— 實測主播會郁，單一格基線會被佢嘅
  //    臉部高光污染，字幕帶由 ~1180..1322 誤擴到 653..1337。
  const probeTimes = [];
  for (let k = 0; k < 12; k++) probeTimes.push(((k + 0.5) * Math.max(...cues.map((c) => c.end))) / 12);
  const profiles = probeTimes.map((t) => rowProfile(mp4, t, h));
  const rowMin = Buffer.alloc(h);
  const rowMax = Buffer.alloc(h);
  for (let y = 0; y < h; y++) {
    let mn = 255;
    let mx = 0;
    for (const p of profiles) {
      const v = p[y] ?? 0;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    rowMin[y] = mn;
    rowMax[y] = mx;
  }
  const range = Buffer.alloc(h);
  for (let y = 0; y < h; y++) range[y] = rowMax[y] - rowMin[y];

  // 2) 字幕帶 = 差異剖面（行最大值 − 行最小值）達到門檻嘅連續區段，圈在下半部
  const band = findBandFromDiff(range, rowMin, h);
  if (!band) {
    console.log(`\n❌ ${base}：全片逐行白像素都冇明顯變化，可能整體冇燒到字幕`);
    bad += 1;
    continue;
  }

  // 3) 逐條字幕量「相對逐行基線多出嘅白像素」
  const ratios = cues.map((c) => {
    const mid = (c.start + c.end) / 2;
    return { mid: Number(mid.toFixed(2)), ratio: excessInBand(rowProfile(mp4, mid, h), rowMin, band) };
  });
  const missing = ratios.filter((x) => x.ratio < THRESHOLD);
  const min = Math.min(...ratios.map((x) => x.ratio));
  const max = Math.max(...ratios.map((x) => x.ratio));

  // 4) 對比度：喺**最差**（多出最少）嗰條字幕嘅時刻量背景亮度
  const worst = ratios.reduce((a, b) => (b.ratio < a.ratio ? b : a), ratios[0]);
  const luma = bandLuma(mp4, worst.mid, band);
  const contrast = contrastOf(luma.ylow);
  /**
   * 量唔到要當**失敗**，唔可以當通過。
   * 實測踩過一次：只讀 stderr 而 metadata 其實寫喺 stdout，於是永遠「未量到」；
   * 若果寫成「量唔到就當過」，就會變成靜靜地放行 —— 呢個係最差嘅失敗方式。
   */
  const contrastOk = contrast !== null && contrast >= MIN_CONTRAST;

  // 5) 影片唔應該長過聲音（尾部凍結格）
  const aDur = probeStreamDur(mp4, "a");
  const vDur = probeStreamDur(mp4, "v");
  const freezeTail = vDur - aDur;
  const tailOk = aDur > 0 && vDur > 0 && freezeTail <= 0.15;

  // 6) 直式片：字幕帶必須收喺平台 UI 覆蓋區之上
  const isVertical = h > w;
  const safeOk = !isVertical || band.bottom <= h - SAFE_BOTTOM;

  const ok = missing.length === 0 && contrastOk && tailOk && safeOk;
  if (!ok) bad += 1;
  console.log(`\n${ok ? "✅" : "❌"} ${base}　${w}x${h}　字幕 ${cues.length} 條`);
  console.log(`   字幕帶 y=${band.top}..${band.bottom}（由逐行時序動態範圍自動校準）`);
  console.log(`   相對逐行基線多出白像素：最低 ${(min * 100).toFixed(2)}%、最高 ${(max * 100).toFixed(2)}%`);
  console.log(
    `   對比度（最差一條 ${worst.mid}s）：背景 YLOW ${luma.ylow ?? "量唔到"} → ${
      contrast === null ? "未量到" : contrast.toFixed(1) + ":1"
    }${contrastOk ? " ✅" : ` ❌ ${contrast === null ? "量唔到對比度（唔可以當通過）" : `低於 ${MIN_CONTRAST}:1`}`}`,
  );
  console.log(
    `   長度：影片 ${vDur.toFixed(2)}s / 聲音 ${aDur.toFixed(2)}s` +
      (tailOk ? " ✅ 同步收尾" : ` ❌ 影片多出 ${freezeTail.toFixed(2)}s（尾部凍結格）`),
  );
  console.log(
    isVertical
      ? `   安全區：字幕帶底邊 ${band.bottom} / 上限 ${h - SAFE_BOTTOM}（底部 ${SAFE_BOTTOM}px 留畀 Shorts UI）` +
          (safeOk ? " ✅" : " ❌ 落入平台 UI 覆蓋區，連帶遮住 AI 披露")
      : `   安全區：橫式片唔受 Shorts 疊加影響，略過`,
  );
  if (missing.length) console.log(`   ✖ ${missing.length} 條量唔到文字：${missing.map((x) => `${x.mid}s(${(x.ratio * 100).toFixed(2)}%)`).join(", ")}`);
}

console.log(`\n共 ${bases.length} 條片：${bases.length - bad} 條通過、${bad} 條有問題`);
process.exit(bad ? 1 : 0);
