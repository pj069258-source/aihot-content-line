// 虛擬主播片嘅共用量度工具。
//
// 為何要抽成一個模組：`check-presenter.mjs`（事後檢查）同 `gen-presenter-full.mjs`
// （生成時逐段驗證）一定要用**同一套**抽格同統計方法。兩邊各自寫一套嘅話，
// 就會出現「生成時過關、事後檢查唔過」或者調參之後兩邊唔一致嘅情況。
//
// ── 為何唔可以靠肉眼
// 主播層最危險嘅失效模式係「生成失敗但睇落正常」。實測踩過：
// 一段 12.25 秒嘅生成片，其中 5.5 秒突然變成**完全唔同嘅場景**（相關性 −0.03），
// 但檔案大小、幀數、時長全部正常 —— 淨係睇 metadata 完全睇唔出。
import { spawnSync } from "node:child_process";

/** 分析解像度。太低分唔出口型，太高會慢；48×64 對「有冇變場景」已經足夠。 */
export const AW = 48;
export const AH = 64;
const PIXELS = AW * AH;

export function probeDuration(ffprobe, file) {
  const r = spawnSync(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
  return Number((r.stdout || "0").trim()) || 0;
}

/**
 * 平均抽 N 格做 raw gray（8-bit）。
 *
 * ── 兩個實測踩過嘅陷阱（兩個都會令統計靜靜地失效）
 *
 * 1. **`-vf` 一定要串成一個參數**（`"scale=48:64,format=gray"`）。
 *    分成 `"-vf","scale=...","format=gray"` 會被 ffmpeg 當成**輸出檔名**，
 *    stdout 變空、之後所有統計都變 0 —— 而我仲以為係「相關性 0」。
 *
 * 2. **一定要 `-fps_mode passthrough`**。ffmpeg 預設為維持固定幀率會**複製格**：
 *    實測「抽 12 格」變成 400 格，令相鄰格相關性假性等於 1.0000。
 *
 * 3. 讀出來係 **8-bit unsigned**，唔可以當 16-bit 讀（讀錯會令亮度數字變成幾千）。
 */
export function sampleGray(ffmpeg, file, count, duration = null) {
  const dur = duration ?? probeDuration(ffmpeg.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1"), file);
  const out = [];
  for (let k = 0; k < count; k++) {
    const t = ((k + 0.5) * dur) / count;
    const r = spawnSync(
      ffmpeg,
      ["-hide_banner", "-loglevel", "error", "-ss", t.toFixed(3), "-i", file,
        "-vf", `scale=${AW}:${AH},format=gray`, "-frames:v", "1", "-fps_mode", "passthrough",
        "-f", "rawvideo", "-"],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    const buf = r.stdout ?? Buffer.alloc(0);
    if (buf.length >= PIXELS) out.push({ t, px: buf.subarray(0, PIXELS) });
  }
  return out;
}

export const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

/** 皮爾遜相關。任一序列冇方差就回 NaN（唔可以回 0 —— 0 會被誤讀成「完全唔相關」）。 */
export function corr(a, b) {
  const ma = mean(a);
  const mb = mean(b);
  let c = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    c += x * y;
    va += x * x;
    vb += y * y;
  }
  return va > 1e-9 && vb > 1e-9 ? c / Math.sqrt(va * vb) : NaN;
}

/** 逐像素時間標準差圖。 */
export function sdMap(frames) {
  const m = new Float64Array(PIXELS);
  for (const f of frames) for (let i = 0; i < PIXELS; i++) m[i] += f.px[i] / frames.length;
  const s = new Float64Array(PIXELS);
  for (const f of frames) for (let i = 0; i < PIXELS; i++) s[i] += (f.px[i] - m[i]) ** 2 / frames.length;
  return Array.from(s, Math.sqrt);
}

/** 讀一張圖做同尺寸 gray（同影片格直接可比）。 */
export function readGray(ffmpeg, imageFile) {
  const r = spawnSync(
    ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-i", imageFile, "-vf", `scale=${AW}:${AH},format=gray`,
      "-frames:v", "1", "-f", "rawvideo", "-"],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  const buf = r.stdout ?? Buffer.alloc(0);
  return buf.length >= PIXELS ? buf.subarray(0, PIXELS) : null;
}

/**
 * 逐段（chunk）驗證。回傳 `{ ok, reasons, lums, minCorrToFirst }`。
 *
 * 兩個門檻都由實測得出，而且**收緊過一次**：
 *   · **亮度跨度 < 8**：好嘅段實測 0.7–1.6；出事段 33–78。
 *     原本訂 25，但實測有一段「亮度跨度 14.3、相關性 0.61」嘅弱段竟然過關，
 *     而出咗片之後身份相關性跌到 0.63、光線起伏 13.7 —— 即係門檻太鬆。
 *   · **同首格相關性 > 0.85**：好嘅段實測 0.92–0.98；弱段 0.61；換場景 0.17–0.39。
 *     原本訂 0.35 係**錯嘅**：0.35 只可以分辨「完全換場景」，分辨唔到「弱段」。
 *
 * 教訓：門檻要訂在「好」同「唔好」之間，而唔係訂在「唔好」同「災難」之間。
 */
export function validateChunk(ffmpeg, ffprobe, file, { samples = 8, lumSpreadMax = 8, minCorr = 0.85 } = {}) {
  const dur = probeDuration(ffprobe, file);
  const frames = sampleGray(ffmpeg, file, samples, dur);
  if (frames.length < 3) {
    return { ok: false, reasons: [`抽唔到足夠格數（得 ${frames.length}）`], lums: [], minCorrToFirst: NaN };
  }
  const lums = frames.map((f) => mean(Array.from(f.px)));
  const spread = Math.max(...lums) - Math.min(...lums);
  const first = Array.from(frames[0].px);
  const cs = frames.slice(1).map((f) => corr(first, Array.from(f.px)));
  const minCorrToFirst = cs.length ? Math.min(...cs) : NaN;

  const reasons = [];
  if (spread > lumSpreadMax) reasons.push(`幀亮度跨度 ${spread.toFixed(1)} 超過 ${lumSpreadMax}（懷疑場景突變）`);
  if (!(minCorrToFirst > minCorr)) reasons.push(`同首格最低相關性 ${Number(minCorrToFirst).toFixed(4)} 低於 ${minCorr}（懷疑換咗場景／人物）`);

  return { ok: reasons.length === 0, reasons, lums, lumSpread: spread, minCorrToFirst, dur };
}

/**
 * 逐格量口部區域嘅動作量，回報「邊一秒凍結」。
 *
 * ── 為何需要（2026-10-11 用戶第二次回報後補上）
 * 用戶睇片之後講「數字人說話時斷斷續續」。當時所有檢查都通過 ——
 * 因為我只有「段內穩定」「身份相關性」「光線穩定」，**冇一個量得到
 * 「口部有冇持續郁」**。
 *
 * 實測之後就見到問題：每個段邊界都有 8–24 格（0.33–1.0 秒）口部完全唔動，
 * 而同期 SRT 顯示嗰度**係連續講話、冇停頓**。
 *
 * 做法：抽口部區域逐格計「格間平均絕對差」。差異接近 0 ＝ 該格凍結。
 * 口部位置用**比例**（相對於畫面大小），唔硬編像素 —— 換解像度都成立。
 */
export function mouthMotion(ffmpeg, ffprobe, file, { duration = null } = {}) {
  const dur = duration ?? probeDuration(ffprobe, file);
  const size = spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" });
  const [vw, vh] = (size.stdout || "").trim().split(",").map(Number);
  if (!vw || !vh) return null;
  // 832x1216 上實測有效嘅口部框：x=310 y=425 w=220 h=150 → 換成比例
  const cx = Math.round(vw * 0.373);
  const cy = Math.round(vh * 0.35);
  const cw = Math.round(vw * 0.264);
  const ch = Math.round(vh * 0.123);
  const W = 80;
  const H = 54;
  const P = W * H;
  const r = spawnSync(
    ffmpeg,
    ["-hide_banner", "-loglevel", "error", "-i", file,
      "-vf", `crop=${cw}:${ch}:${cx}:${cy},scale=${W}:${H},format=gray`,
      "-fps_mode", "passthrough", "-f", "rawvideo", "-"],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  const b = r.stdout ?? Buffer.alloc(0);
  const n = Math.floor(b.length / P);
  if (n < 24) return null;
  const diffs = [];
  for (let k = 1; k < n; k++) {
    let s = 0;
    for (let i = 0; i < P; i++) s += Math.abs(b[k * P + i] - b[(k - 1) * P + i]);
    diffs.push(s / P);
  }
  const perSecond = [];
  for (let s = 0; s * 24 < diffs.length; s++) {
    const seg = diffs.slice(s * 24, Math.min((s + 1) * 24, diffs.length));
    let run = 0;
    let longest = 0;
    for (const x of seg) {
      if (x < 1.0) {
        run += 1;
        if (run > longest) longest = run;
      } else run = 0;
    }
    perSecond.push({ t: s, mean: mean(seg), longestFreeze: longest });
  }
  const frozen = perSecond.filter((x) => x.longestFreeze >= 15);
  return { seconds: perSecond, frozen, fps: 24, dur };
}

/**
 * 抽 N 格做中等解像度 RGB，量**色偏、亮度、銳度**。
 *
 * ── 為何需要呢個（2026-10-11 用戶實測回報後補上）
 * 上面嘅 `validateChunk` 只睇「段內部」一致性，量唔到**段與段之間嘅累積漂移**：
 * 用戶睇片之後指出「1–12 秒最好，之後顏色有偏差、亮度唔同、畫面漸漸模糊、
 * 人物唔自然」—— 而我當時所有檢查都話通過（因為每段自己都好穩定）。
 *
 * 呢個函數就係要補上呢個盲點：跨度係**整條片**，唔係逐段。
 *
 * 銳度用 **Laplacian 方差**（對模糊最敏感嘅經典指標）：
 * 畫面越模糊，高頻越少，Laplacian 方差越低。
 */
export function frameStats(ffmpeg, file, count, duration = null) {
  const dur = duration ?? probeDuration(ffmpeg.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1"), file);
  const W = 256;
  const H = 384;
  const out = [];
  for (let k = 0; k < count; k++) {
    const t = ((k + 0.5) * dur) / count;
    const r = spawnSync(
      ffmpeg,
      ["-hide_banner", "-loglevel", "error", "-ss", t.toFixed(3), "-i", file,
        "-vf", `scale=${W}:${H}`, "-frames:v", "1", "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      { maxBuffer: 32 * 1024 * 1024 },
    );
    const b = r.stdout ?? Buffer.alloc(0);
    if (b.length < W * H * 3) continue;
    let sr = 0;
    let sg = 0;
    let sb = 0;
    const g = new Float64Array(W * H);
    for (let i = 0, p = 0; i < W * H; i++, p += 3) {
      sr += b[p];
      sg += b[p + 1];
      sb += b[p + 2];
      g[i] = 0.2126 * b[p] + 0.7152 * b[p + 1] + 0.0722 * b[p + 2];
    }
    const n = W * H;
    // Laplacian 方差（略過邊界一圈）
    const laps = [];
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        laps.push(4 * g[i] - g[i - 1] - g[i + 1] - g[i - W] - g[i + W]);
      }
    }
    const lm = mean(laps);
    const sharpness = mean(laps.map((v) => (v - lm) ** 2));
    out.push({ t, r: sr / n, g: sg / n, b: sb / n, luma: mean(Array.from(g)), sharpness });
  }
  return out;
}
