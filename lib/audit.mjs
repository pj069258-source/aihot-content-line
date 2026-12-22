// 接地審查：機械驗證口播稿嘅內容真係嚟自原材料。
//
// 為何要有呢一層：稿係模型寫嘅，模型最常見嘅錯係把數字、版本、專名寫成原材料冇嘅嘢。
// 呢個檢查唔判斷文筆，只做三件事：
//   1. 稿入面每個阿拉伯數字，必須在原材料出現（去逗號後比對）。
//   2. 稿入面每個拉丁字母專名（公司／模型／產品／技術縮寫），必須在原材料出現（不分大小寫）。
//   3. 禁用詞同禁止聲稱（我實測過之類）一律標紅。
//
// 設計取態：寧可漏報，唔要誤報。所以：
//   - 中文數字（例如「一萬億」）唔做硬性判定，只列出來叫人覆核 —— 因為原材料係簡體
//     （「1 萬億」），簡繁與中阿數字混寫會造成大量假警報。
//   - 常見通用詞（AI、API 等）在白名單內，唔算專名。

const GENERIC_LATIN = new Set([
  "ai", "api", "apis", "llm", "llms", "url", "id", "ok", "cpu", "gpu", "saas", "sdk",
  "token", "tokens", "pro", "max", "beta", "preview", "studio", "plus", "vs",
]);

const BANNED_WORDS = [
  "震驚", "重磅", "顛覆", "革命性", "劃時代", "划时代", "炸裂", "必看", "不容錯過",
  "史上最強", "重新定義", "震撼", "業界震驚",
];

const FORBIDDEN_CLAIMS = ["我實測", "我采訪", "我採訪", "我睇過原文", "我親自", "筆者實測", "我們實測"];

/** 拆出稿入面嘅阿拉伯數字（已去掉千分位逗號）。 */
export function arabicNumbers(text) {
  const out = new Set();
  for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    out.add(m[0].replace(/,/g, ""));
  }
  return [...out];
}

/** 拆出稿入面嘅拉丁字母專名。 */
export function latinTokens(text) {
  const out = new Set();
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9]*(?:[.\-+][A-Za-z0-9]+)*/g)) {
    const t = m[0];
    if (t.length < 2) continue;
    if (GENERIC_LATIN.has(t.toLowerCase())) continue;
    out.add(t);
  }
  return [...out];
}

/** 中文數字詞（用於人工覆核，唔作硬判定）。 */
export function chineseNumerals(text) {
  const out = new Set();
  for (const m of text.matchAll(/[零一二三四五六七八九十百千萬万億亿兩两]{2,}/g)) {
    const t = m[0];
    // 只留真正帶數量級嘅（避免「一併」「一直」之類）
    if (!/[百千萬万億亿]/.test(t)) continue;
    out.add(t);
  }
  return [...out];
}

function normalize(text) {
  return (text ?? "").replace(/,/g, "").toLowerCase();
}

/**
 * @param {string} script 口播稿正文
 * @param {string} title  生成嘅標題
 * @param {object} item   AIHOT item（含 summary/originalTitle/reason/source/links）
 */
export function auditScript(script, title, item) {
  const haystack = normalize([
    item?.title,
    item?.originalTitle,
    item?.summary,
    item?.reason,
    item?.source?.name,
    item?.links?.original,
  ].filter(Boolean).join("\n"));

  const nums = arabicNumbers(script).filter((n) => !haystack.includes(normalize(n)));
  const latins = latinTokens(script).filter((t) => !haystack.includes(t.toLowerCase()));
  const cns = chineseNumerals(script);
  const banned = BANNED_WORDS.filter((w) => script.includes(w) || (title ?? "").includes(w));
  const claims = FORBIDDEN_CLAIMS.filter((w) => script.includes(w));

  const errors = [...nums.map((n) => `數字「${n}」原文冇`), ...banned.map((w) => `禁用詞「${w}」`), ...claims.map((w) => `禁止聲稱「${w}」`)];
  const warnings = [...latins.map((t) => `專名「${t}」原文冇（可能係通用詞或翻譯）`), ...cns.map((t) => `中文數字「${t}」（請對照原文）`)];

  return { numbers: nums, latins, chineseNumerals: cns, banned, claims, errors, warnings, ok: errors.length === 0 };
}

/** 生成 markdown 檢查區塊。 */
export function auditBlock(result) {
  const lines = ["## 自動接地檢查（機器生成）", ""];
  if (result.ok && !result.warnings.length) {
    lines.push("✅ 全部數字與專名均可在原材料找到，無禁用詞。", "");
    return lines.join("\n");
  }
  if (result.errors.length) {
    lines.push("**❌ 必須人手處理：**", ...result.errors.map((e) => `- ${e}`), "");
  }
  if (result.warnings.length) {
    lines.push("**⚠️ 請覆核（未必有錯）：**", ...result.warnings.map((w) => `- ${w}`), "");
  }
  if (!result.errors.length && !result.warnings.length) lines.push("✅ 無問題", "");
  return lines.join("\n");
}
