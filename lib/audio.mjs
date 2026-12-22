// 音頻處理：響度量度同正規化。
//
// 為何要抽成共用模組：影片（第三階段）同聲音樣本（make-voice-samples.mjs）
// **一定要用同一套響度標準**。實測踩過：樣本起初係未正規化嘅原始 TTS（-19.3 ～ -21.5 LUFS），
// 而實際出街嘅片係 -14 LUFS —— 即係用戶比較聲音時聽到嘅唔係成品音量，
// 而且三把聲差 2.2 dB 會令大聲嗰把聽落「好啲」，係有偏差嘅比較。
import { spawnSync } from "node:child_process";
import { config } from "../config.mjs";

/** YouTube 目標：integrated -14 LUFS；true peak 上限用官方文檔寫嘅 **-1 dBTP**。 */
export const LOUDNESS = { I: -14, TP: -1.0, LRA: 11 };

/** 量度響度（EBU R128）：integrated LUFS 同 true peak dBFS。 */
export function measureLoudness(file) {
  const r = spawnSync(config.ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-filter_complex", "ebur128=peak=true", "-f", "null", "-"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const err = r.stderr ?? "";
  const iAll = [...err.matchAll(/I:\s+(-?[\d.]+)\s+LUFS/g)];
  const pAll = [...err.matchAll(/Peak:\s+(-?[\d.]+)\s+dBFS/g)];
  return {
    integrated: iAll.length ? Number(iAll[iAll.length - 1][1]) : null,
    truePeak: pAll.length ? Number(pAll[pAll.length - 1][1]) : null,
  };
}

/**
 * 響度正規化嘅 filter：兩段式 loudnorm（measured_* + linear）。
 *
 * 注意：呢個 filter **唔保證最終檔案嘅 true peak**，因為 AAC 編碼本身會令真峰值上升
 * （實測：filter 輸出 -1.0 dBTP → 編碼後 -0.6 dBTP）。
 * 所以第三階段會喺編碼之後**再量成品**，超標就做純音頻 trim + 直接複製視訊（見 `peakTrimDb`）。
 */
export function loudnormFilter(file) {
  const spec = `loudnorm=I=${LOUDNESS.I}:TP=${LOUDNESS.TP}:LRA=${LOUDNESS.LRA}`;
  const probe = spawnSync(config.ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-af", `${spec}:print_format=json`, "-f", "null", "-"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const err = probe.stderr ?? "";
  const j = err.lastIndexOf("{");
  const k = err.lastIndexOf("}");
  if (j < 0 || k <= j) return null;
  try {
    const m = JSON.parse(err.slice(j, k + 1));
    if (!m.input_i || m.input_i === "-inf") return null;
    return `${spec}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  } catch {
    return null;
  }
}

/**
 * Dynamic（非 linear）loudnorm 濾鏡：同 `loudnormFilter` 一樣兩段式量度，
 * 但 linear=false，靠動態壓縮去達標。
 *
 * 為何需要：linear 模式要守住 TP 上限，輸入 TP 過低時（例如 -5.2 dB）只能
 * 放大約 0.5 dB，成品響度卡喺 -15.8 LUFS（實測）。Dynamic 模式實測 -14.5。
 * 只喺 linear 成品未達標時由第三階段救援用，唔會影響其他片。
 */
export function loudnormDynamicFilter(file) {
  const spec = `loudnorm=I=${LOUDNESS.I}:TP=${LOUDNESS.TP}:LRA=${LOUDNESS.LRA}`;
  const probe = spawnSync(config.ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-af", `${spec}:print_format=json`, "-f", "null", "-"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const err = probe.stderr ?? "";
  const j = err.lastIndexOf("{");
  const k = err.lastIndexOf("}");
  if (j < 0 || k <= j) return null;
  try {
    const m = JSON.parse(err.slice(j, k + 1));
    if (!m.input_i || m.input_i === "-inf") return null;
    return `${spec}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=false`;
  } catch {
    return null;
  }
}

/**
 * 成品真峰值超標時要用嘅靜態 trim（dB，只會係 0 或者負數）。
 * 純音頻重編 + `-c:v copy` 複製視訊，所以唔會再損視訊。
 *
 * 為何要迭代而唔係一次過加餘量：**AAC 重編本身會再引入同信號成比例嘅真峰值 overshoot**，
 * 所以編碼前守唔住編碼後。兩個做法實測比較過：
 *   - 加 0.3 dB 餘量一次過瞄低 → TP 全部達標，但**響度被推低到 -15.0～-15.7 LUFS**（過度補償）。
 *   - 唔加餘量、逐步收斂（每次約 0.1–0.4 dB）→ TP 一樣達標，而響度只低 0.3 dB 左右。
 * 所以揀後者：目標就係 `LOUDNESS.TP` 本身，收斂到差 0.05 dB 內就停。
 */
export function peakTrimDb(file) {
  const m = measureLoudness(file);
  if (m.truePeak === null) return 0;
  return Math.min(0, LOUDNESS.TP - m.truePeak);
}

/** 把一個音檔正規化到目標響度，輸出 mp3。回傳 { ok, filter } 方便呼叫者出聲。 */
export function normalizeAudio(src, dest) {
  const filter = loudnormFilter(src);
  if (!filter) return { ok: false, filter: null };
  const r = spawnSync(
    config.ffmpeg,
    // -ar 48000 要寫明：loudnorm 內部係 192 kHz，唔指定就會跟佢輸出，
    // 而 MP3 上限係 48 kHz，靠 libmp3lame 自己收窄係脆弱嘅。
    ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-af", filter, "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "48000", dest],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  return { ok: r.status === 0, filter };
}
