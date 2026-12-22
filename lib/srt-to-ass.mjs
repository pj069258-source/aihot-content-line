// SRT → ASS 轉換。
//
// 為何唔直接用 ffmpeg 的 subtitles force_style：force_style 裡嘅 FontSize／MarginV 係 ASS
// **script 座標**（libass 對 SRT 預設 PlayResY 只有 288），會被按影片高度放大。
// 實測 MarginV=300 在 1920 高的影片會被放大約 6.67 倍推到畫面外，字幕直接消失。
// 自己輸出 ASS 並寫明 PlayResX/PlayResY = 影片像素，座標就係像素，所見即所得。

import { wrapCjk } from "./text.mjs";

/** 秒 → ASS 時間 H:MM:SS.cc */
function assTime(seconds) {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const cs = Math.round((s - Math.floor(s)) * 100);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${h}:${p(m)}:${p(sec)}.${p(cs)}`;
}

/** "00:00:01,234" → 秒 */
function parseSrtTime(t) {
  const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(t.trim());
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

/** 解析 SRT 為 [{start,end,text}] */
export function parseSrt(srt) {
  const cues = [];
  const blocks = srt.replace(/\r\n/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (!lines.length) continue;
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) continue;
    const [a, b] = lines[timeIdx].split("-->");
    const start = parseSrtTime(a);
    const end = parseSrtTime(b);
    if (start === null || end === null) continue;
    const text = lines.slice(timeIdx + 1).join(" ").trim();
    if (text) cues.push({ start, end, text });
  }
  return cues;
}

/** ASS 文字轉義：花括號係覆寫區塊；換行交由呼叫方以 \N 明確指定。 */
function escapeAss(text) {
  return text.replace(/[{}]/g, "").replace(/\s*\n\s*/g, " ").replace(/\s{2,}/g, " ").trim();
}

/**
 * @param {string} srt     edge-tts 產生的字幕
 * @param {object} opts    { width, height, fontName, fontSize, marginV, outline, primary, outlineColour, bold }
 * @returns {string}       ASS 檔內容
 */
export function srtToAss(srt, opts) {
  const {
    width,
    height,
    fontName = "Microsoft JhengHei",
    fontSize = 52,
    marginV = 260,
    outline = 3,
    primary = "&H00FFFFFF",
    outlineColour = "&H00000000",
    bold = -1,
    /** 每行最多幾個中文字寬；唔填就唔預先斷行（靠 libass，唔可靠）。 */
    wrapWidth = 0,
    /**
     * 明確指定字幕位置 { x, y }（底部中心）。**強烈建議填**：
     * 實測 libass 靠 Style 的 Alignment=2 + MarginV 排位時，同一條片內唔同字幕會高低不一
     * （底部量到 1391 / 1563 / 1611 都有），係肉眼可見嘅跳位。用 \pos 就完全確定。
     */
    pos = null,
  } = opts;

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    // WrapStyle: 2 = 唔自動換行，只用我哋自己插入嘅 \N。
    // 唔可以用 0/3 靠 libass 自動斷 —— 實測中文長句會衝出畫面兩邊。
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.601",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${fontName},${fontSize},${primary},&H000000FF,${outlineColour},&H80000000,${bold},0,0,0,100,100,0,0,1,${outline},1,2,80,80,${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const events = parseSrt(srt).map((c) => {
    const clean = escapeAss(c.text);
    const wrapped = wrapWidth > 0 ? wrapCjk(clean, wrapWidth).join("\\N") : clean;
    // \an2 = 底部中心；\pos 明確指定座標，避免 libass 自動排位造成逐句跳位。
    const body = pos ? `{\\an2\\pos(${Math.round(pos.x)},${Math.round(pos.y)})}${wrapped}` : wrapped;
    return `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,${body}`;
  });

  return `${header.concat(events).join("\n")}\n`;
}
