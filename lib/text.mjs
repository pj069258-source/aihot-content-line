// 文字排版小工具。
//
// 為何要自己做斷行：libass 對「無空格的中文長句」唔可靠 —— 實測 WrapStyle 0/3 都會令字幕
// 衝出畫面兩邊。與其猜 libass 行為，不如自己按字寬斷好、插入 \N，再叫 libass 唔好自動換行。

/**
 * 字寬估算（以「一個中文字」為 1 單位）。
 * 空格同拉丁字母實際比中文窄，估值過大會令每行斷得太早、出現孤字（實測踩過）。
 */
function charWidth(ch) {
  if (ch === " " || ch === "\t") return 0.3;
  if (/[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f]/.test(ch)) return 1;
  return 0.5;
}

const widthOf = (s) => [...s].reduce((a, c) => a + charWidth(c), 0);

/** 唔可以出現在行首的標點（避頭點），同唔可以出現在行尾的開引號。 */
const NO_LINE_START = "，。、；：？！）］｝」』】》〉”’…—·%,.;:?!)]}";
const NO_LINE_END = "（［｛「『【《〈“‘([{";

/** 避頭點：把行首標點拉回上一行，把行尾開引號推到下一行。 */
function fixLineBreaks(lines) {
  for (let i = 1; i < lines.length; i++) {
    const chars = [...lines[i]];
    if (chars.length && NO_LINE_START.includes(chars[0])) {
      lines[i - 1] += chars[0];
      lines[i] = chars.slice(1).join("");
    }
  }
  for (let i = 0; i < lines.length - 1; i++) {
    const chars = [...lines[i]];
    if (chars.length && NO_LINE_END.includes(chars[chars.length - 1])) {
      lines[i] = chars.slice(0, -1).join("");
      lines[i + 1] = chars[chars.length - 1] + lines[i + 1];
    }
  }
  return lines.filter((l) => l.trim() !== "");
}

/**
 * 把文字斷成每行不超過 maxWidth（以「中文字寬」為單位）的多行。
 * - 拉丁詞盡量唔從中間切開（優先斷在空白處）
 * - 每行去頭尾空白（否則 \N 之後會出現縮排）
 * - 避免最後一行只剩一兩個字（孤字），會由上一行搬字過去
 * - 避頭點：行首唔可以係標點，行尾唔可以係開引號
 */
export function wrapCjk(text, maxWidth) {
  const lines = [];
  let line = "";
  let w = 0;
  let lastSpace = -1;

  const flush = () => {
    const t = line.trim();
    if (t) lines.push(t);
    line = "";
    w = 0;
    lastSpace = -1;
  };

  for (const ch of text) {
    if (ch === "\n") {
      flush();
      continue;
    }
    const cw = charWidth(ch);
    if (w + cw > maxWidth && line) {
      if (lastSpace > 0 && /[A-Za-z0-9]/.test(ch)) {
        const tail = line.slice(lastSpace + 1);
        const head = line.slice(0, lastSpace).trim();
        if (head) lines.push(head);
        line = tail;
        w = widthOf(tail);
        lastSpace = -1;
      } else {
        flush();
      }
    }
    line += ch;
    if (ch === " ") lastSpace = line.length - 1;
    w += cw;
  }
  flush();

  // 孤字修正：最後一行太短就由上一行搬字，避免「態」獨自一行
  if (lines.length >= 2) {
    const last = [...lines[lines.length - 1]];
    if (last.length <= 2) {
      const prev = [...lines[lines.length - 2]];
      const move = Math.min(2, Math.max(0, prev.length - 1));
      if (move > 0) {
        lines[lines.length - 2] = prev.slice(0, prev.length - move).join("").trimEnd();
        lines[lines.length - 1] = prev.slice(prev.length - move).join("") + lines[lines.length - 1];
      }
    }
  }
  return fixLineBreaks(lines);
}

/** 影片可用寬度換算成「可容納幾個中文字」。 */
export function wrapWidthFor(videoWidth, fontSize, margin = 80, safety = 0.95) {
  return Math.max(6, Math.floor(((videoWidth - margin * 2) / fontSize) * safety));
}

/**
 * 平衡斷行：喺**唔增加行數**嘅前提下，揀行長最平均嘅嗰個斷法。
 *
 * 為何要：貪心斷行（`wrapCjk`）會留低極短嘅尾行 —— 實測 14 條標題有 **12 條**中招，
 * 好幾條尾行只得 3 個字（「嘅信任」「戶使用」「入模型」）。
 * 標題係文字卡產品嘅門面，一條 3 字孤行睇落好業餘。
 *
 * 做法：由 `maxWidth` 逐步收窄，只接受**行數同貪心一樣**嘅候選（唔可以為咗平均而多開一行），
 * 再用「最短行 ÷ 最長行」揀最平均嘅。冇更好嘅就照用貪心。
 */
export function wrapBalanced(text, maxWidth, minRatio = 0.6) {
  const greedy = wrapCjk(text, maxWidth);
  if (greedy.length < 2) return greedy;
  const spread = (lines) => {
    const lens = lines.map((l) => widthOf(l));
    const max = Math.max(...lens);
    const min = Math.min(...lens);
    return max > 0 ? min / max : 0;
  };
  let best = greedy;
  let bestScore = spread(greedy);
  const floor = Math.max(6, Math.floor(maxWidth * minRatio));
  for (let w = maxWidth - 1; w >= floor; w--) {
    const cand = wrapCjk(text, w);
    if (cand.length !== greedy.length) continue; // 唔可以多開一行
    const s = spread(cand);
    if (s > bestScore) {
      best = cand;
      bestScore = s;
    }
  }
  return best;
}

/**
 * drawtext 的行高倍數。
 *
 * 陷阱：`line_spacing` 係加在**字型的自然行高**之上，唔係加在字級上。
 * 實測（msjhbd.ttc，fontsize 72 + line_spacing 24）實際行距 = 128px，
 * 即自然行高 = 104px = 1.44 × 字級。當成 1.0 會少算成行，令下一個區塊疊上去。
 */
export const FONT_LINE_FACTOR = 1.45;

/** 單行自然高度。 */
export function lineHeight(fontSize) {
  return Math.round(fontSize * FONT_LINE_FACTOR);
}

/** 一個多行文字區塊的總高度（用於計算下一個區塊的 y）。 */
export function blockHeight(lineCount, fontSize, lineSpacing = 0) {
  const lh = lineHeight(fontSize);
  return (Math.max(1, lineCount) - 1) * (lh + lineSpacing) + lh;
}

