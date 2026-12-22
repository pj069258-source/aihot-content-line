// 繁簡轉換。
//
// 用 OpenCC（opencc-python-reimplemented，已審核後離線安裝）做**確定性**字形轉換，
// 唔用模型 —— 轉換唔應該有幻覺風險。
//
// 為何要自己補一層修正：OpenCC 係字級＋詞典轉換，對單字歧義會揀錯。
// 實測：「并产生大量流量」嘅「并」意為「並且」，正確係「並」，
// 但 s2hk 轉成「併」（合併義）。所以加一層保守修正。
import { spawnSync } from "node:child_process";
import { config } from "../config.mjs";

/** 呢啲詞裡面「併」係正確嘅（合併義），唔可以改成「並」。 */
const MERGE_WORDS = [
  "合併", "併購", "併入", "併發", "兼併", "併吞", "併排", "併合", "併攏",
  "併聯", "歸併", "併案", "併科", "併存", "併攏", "併購案", "合併案",
];

/** 保守修正：只動已知會轉錯嘅情況，其餘一律保留 OpenCC 結果。 */
export function fixAmbiguities(text) {
  const marks = [];
  let out = text;
  // 先把「合併」類詞遮蔽，避免被下面的替換誤傷
  MERGE_WORDS.forEach((w, i) => {
    const token = `\u0000${i}\u0000`;
    while (out.includes(w)) {
      marks.push(w);
      out = out.replace(w, token);
    }
  });
  // 「并/併」作連接詞時應為「並」
  out = out.replace(/併/g, "並");
  // 還原被遮蔽的詞
  marks.forEach((w, i) => {
    out = out.replace(`\u0000${i}\u0000`, w);
  });
  return out;
}

/**
 * 公司名正規化：中文譯名 → 英文原名。
 *
 * 為何要：稿嘅 SYSTEM prompt 已經寫明「公司名、模型名、產品名、技術縮寫保留英文原文」，
 * 但模型唔一定跟 —— 實測 15 條之中有 2 條用咗「英偉達」「微軟」，其餘 13 條用 NVIDIA／Microsoft。
 * 同一條頻道嘅標題一時中文一時英文，睇落唔專業，而且英文名喺 YouTube 搜尋上更有效。
 * 所以用**確定性對照**收口，唔靠模型自律。
 *
 * 只收無歧義嘅大公司名（「超微」可以指 AMD 或 Supermicro，所以唔收）。
 */
const COMPANY_NAMES = [
  ["英偉達", "NVIDIA"],
  ["微軟", "Microsoft"],
  ["谷歌", "Google"],
  ["亞馬遜", "Amazon"],
  ["臉書", "Facebook"],
  ["特斯拉", "Tesla"],
  ["英特爾", "Intel"],
  ["蘋果", "Apple"],
  ["三星", "Samsung"],
  ["台積電", "TSMC"],
  ["臺積電", "TSMC"],
  ["字節跳動", "ByteDance"],
  ["阿里巴巴", "Alibaba"],
  ["騰訊", "Tencent"],
  ["百度", "Baidu"],
  ["華為", "Huawei"],
  ["微軟亞洲研究院", "Microsoft Research Asia"],
];

const CJK_CHAR = /[\u3400-\u9fff]/;
/** 中文標點：拉丁字貼住標點時唔需要空格（「NVIDIA，」而唔係「NVIDIA ，」）。 */
const CJK_PUNCT = /[，。、；：？！「」『』（）〈〉《》【】…—·]/;
const LATIN_ALNUM = /[A-Za-z0-9]/;

/**
 * 把 `cn` 換成 `en`，並在拉丁字與中文之間補一個空格。
 *
 * 為何要補：直接替換會出「Microsoft同 Hugging Face」（拉丁字貼住中文）——
 * 而本項目其餘稿件一律有空格（例如「NVIDIA 與 CoreWeave」）。單元測試捉到呢個問題。
 * 唔會喺中文標點前後加空格。
 */
function replaceWithSpacing(text, cn, en) {
  let out = "";
  let i = 0;
  for (;;) {
    const at = text.indexOf(cn, i);
    if (at < 0) {
      out += text.slice(i);
      return out;
    }
    out += text.slice(i, at);
    const prev = out.slice(-1);
    const next = text.slice(at + cn.length, at + cn.length + 1);
    const needBefore = prev !== "" && (CJK_CHAR.test(prev) || LATIN_ALNUM.test(prev)) && !CJK_PUNCT.test(prev);
    const needAfter = next !== "" && CJK_CHAR.test(next) && !CJK_PUNCT.test(next);
    out += (needBefore ? " " : "") + en + (needAfter ? " " : "");
    i = at + cn.length;
  }
}

/** 把中文公司譯名換成英文原名（其餘一律不動）。 */
export function normalizeCompanyNames(text) {
  let out = String(text ?? "");
  for (const [cn, en] of COMPANY_NAMES) {
    if (out.includes(cn)) out = replaceWithSpacing(out, cn, en);
  }
  return out;
}

/**
 * 批量簡→繁（香港）。一次 Python 呼叫處理全部字串，避免逐條啟動解譯器。
 * @param {string[]} texts
 * @param {string} cfg OpenCC 配置；s2hk = 簡體→香港繁體
 */
export function toTraditionalHk(texts, cfg = "s2hk") {
  if (!texts.length) return [];
  const script = [
    "import sys, json, opencc",
    // Windows 上 Python 預設用本地碼頁（cp936）寫 stdout，會被 Node 當 UTF-8 解碼而變亂碼。
    // 必須兩邊都強制 UTF-8：這裡 reconfigure，spawn 時再設 PYTHONIOENCODING。
    "sys.stdin.reconfigure(encoding='utf-8')",
    "sys.stdout.reconfigure(encoding='utf-8')",
    `cc = opencc.OpenCC(${JSON.stringify(cfg)})`,
    "data = json.load(sys.stdin)",
    "json.dump([cc.convert(t) for t in data], sys.stdout, ensure_ascii=False)",
  ].join("\n");
  const r = spawnSync(config.tts.python, ["-c", script], {
    input: JSON.stringify(texts),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
  });
  if (r.status !== 0) throw new Error(`OpenCC 轉換失敗：${(r.stderr || "").slice(0, 300)}`);
  const parsed = JSON.parse(r.stdout);
  // 防禦：解碼失敗會留下替換字元，寧可報錯都唔好把亂碼寫入卡片。
  const bad = parsed.find((t) => typeof t !== "string" || t.includes("\uFFFD"));
  if (bad !== undefined) throw new Error("OpenCC 輸出編碼異常（含替換字元），已中止");
  return parsed.map(fixAmbiguities);
}
