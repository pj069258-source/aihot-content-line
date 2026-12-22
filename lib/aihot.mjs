// 讀取自架 AIHOT 的公開讀取層（伺服器對伺服器，本機）。
// 用 API 而唔直接讀資料庫：AIHOT 保持原裝，上游更新可以隨時合併。
import { config } from "../config.mjs";

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`AIHOT ${res.status} ${url}\n${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/**
 * 已入選（精選）的條目。
 * mode=selected 是 API 預設；window 可為 24h 或 7d。
 */
export async function selectedItems({ limit = 5, window = "7d", category = null, q = null } = {}) {
  const url = new URL("/api/v1/items", config.aihotBase);
  url.searchParams.set("mode", "selected");
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("window", window);
  if (category) url.searchParams.set("category", category);
  if (q) url.searchParams.set("q", q);
  const json = await getJson(url);
  return json.items ?? [];
}

/** 熱點榜（同一件事被幾多個獨立來源報導）。 */
export async function hotTopics({ limit = 10 } = {}) {
  const url = new URL("/api/v1/hot-topics", config.aihotBase);
  url.searchParams.set("limit", String(limit));
  const json = await getJson(url);
  return json.items ?? json.topics ?? [];
}

/** 單條詳情（含摘要、原始標題、分類、標籤），供接地審查用。 */
export async function itemById(id) {
  return getJson(new URL(`/api/site/items/${encodeURIComponent(id)}`, config.aihotBase));
}

/**
 * 最新一期日報（上游已出刊時先有）。未出刊時 API 回 404，屬正常狀態，回 null。
 *
 * 實際形狀（實測）：{ schemaVersion, report: { date, generatedAt, windowStart, windowEnd,
 *   links, attribution, lead: { title, leadParagraph },
 *   sections: [{ label, items: [{ title, summary, source:{name}, links:{aihot,original} }] }],
 *   flashes: [...] } }
 *
 * 注意：公開 API **冇 itemId** —— 條目已經帶齊 title／summary／source／links，
 * 可以直接當材料用，唔需要再逐條查。
 */
export async function latestDaily() {
  try {
    return await getJson(new URL("/api/v1/dailies/latest", config.aihotBase));
  } catch {
    return null;
  }
}

/** 把日報攤平成材料陣列（lead 排最先，之後按分節次序；同標題合併而唔係丟棄）。 */
export function dailyItems(daily) {
  const report = daily?.report;
  if (!report) return [];

  // 先把分節／快訊嘅完整條目（帶 source、links）收集起來
  const rich = new Map();
  const order = [];
  const consider = (it) => {
    const title = String(it?.title ?? "").trim();
    if (!title) return;
    const prev = rich.get(title);
    if (!prev) {
      rich.set(title, it);
      order.push(title);
      return;
    }
    // 同名條目：合併，保留有值嘅欄位（唔可以覆蓋成空）
    const merged = { ...prev };
    for (const [k, v] of Object.entries(it)) if (v !== null && v !== undefined && v !== "") merged[k] = v;
    rich.set(title, merged);
  };
  for (const s of report.sections ?? []) for (const it of s.items ?? []) consider(it);
  for (const it of report.flashes ?? []) consider(it);

  // lead 只有標題＋導語，冇 source —— 要靠同名嘅完整條目補返，唔可以當成新條目蓋過它
  const out = [];
  const emit = (title, leadParagraph) => {
    const it = rich.get(title) ?? {};
    out.push({
      title,
      summary: leadParagraph || it.summary || "",
      source: it.source ?? { name: "" },
      links: it.links ?? {},
      fromDaily: true,
    });
  };
  const leadTitle = String(report.lead?.title ?? "").trim();
  if (leadTitle) {
    if (!rich.has(leadTitle)) rich.set(leadTitle, {});
    emit(leadTitle, report.lead.leadParagraph);
  }
  for (const t of order) if (t !== leadTitle) emit(t, null);
  return out;
}

/** 健康檢查：確認自架實例在線。 */
export async function health() {
  return getJson(new URL("/api/health", config.aihotBase));
}

/**
 * 只保留「有內容」嘅材料。
 *
 * 為何要：日報嘅 `flashes` 只有標題、冇 summary（已由引擎原始碼同單元測試確認）。
 * 用裸標題寫口播稿會逼模型填補 —— 而填補就係幻覺嘅來源。
 * 只要仲有 ≥2 條有摘要嘅材料，就唔用冇摘要嘅（唔夠 2 條就唯有用返全部）。
 */
export function usableMaterial(items) {
  const rich = items.filter((it) => String(it?.summary ?? "").trim().length > 0);
  return rich.length >= 2 ? rich : items;
}

/** 某個時間點喺北京係邊一日（YYYY-MM-DD）。 */
export function beijingDateOf(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
}

/**
 * 匯總稿命名用嘅「材料日期」：取材料入面最新嗰條嘅日期。
 *
 * 為何唔可以用「今日」：匯總稿喺未出日報之前會 fallback 用精選。
 * 如果 fallback 用「今日」（北京）命名，喺 **00:00–08:00 之間**跑就會先用咗當日嘅
 * `-roundup` 名 —— 到 08:00 真日報出刊之後，同一日嘅真·日報匯總稿就會被
 * `--skip-existing` 守衛**永久跳過**（因為檔名已經存在）。
 * 用材料日期就唔會撞：材料多數係前一晚採集，日期自然係前一日。
 */
export function materialDateOf(items, fallbackToday) {
  // 注意：唔可以直接傳 undefined 入 beijingDateOf —— 佢會回退用「現在」，
  // 咁就會靜默用返今日，正好重現呢個函式想避免嘅缺陷（單元測試捉到過）。
  const stamps = (items ?? [])
    .map((it) => (it?.discoveredAt ? beijingDateOf(it.discoveredAt) : null))
    .filter(Boolean)
    .sort();
  return stamps.length ? stamps[stamps.length - 1] : fallbackToday;
}
