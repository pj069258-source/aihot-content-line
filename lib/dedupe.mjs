// 去重：確保「一件事一條腳本」。
//
// 兩層防護，缺一不可：
//  1) AIHOT 自己的事實分組（fact_articles）—— 可靠，但實測有漏（同一單新聞可能一邊有 fact、一邊無）。
//  2) 模型歸併 —— 補上第 1 層漏掉嘅同一件事，避免出兩條幾乎一樣嘅腳本
//     （YouTube「大量生產、重複性內容」政策正正針對呢樣）。
import { chat } from "./llm.mjs";

const byScore = (a, b) => (b.score ?? 0) - (a.score ?? 0);

/** 第 1 層：按 fact 歸併，每組留最高分嗰條。未有 fact 嘅各自成一組。 */
export function collapseByFact(items, factMap) {
  const groups = new Map();
  const merged = [];
  for (const it of items) {
    const f = factMap.get(it.id);
    if (!f) {
      groups.set(`solo:${it.id}`, [it]);
      continue;
    }
    const key = `fact:${f.factId}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  for (const [key, members] of groups) {
    const sorted = [...members].sort(byScore);
    merged.push(sorted[0]);
    if (sorted.length > 1) {
      console.log(`  [fact] 合併 ${sorted.length} 條 → 保留 ${sorted[0].score} 分《${sorted[0].title}》`);
      for (const drop of sorted.slice(1)) console.log(`         丟棄 ${drop.score} 分《${drop.title}》（${drop.source?.name}）`);
    }
  }
  return merged;
}

function extractJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型冇回傳 JSON");
  return JSON.parse(text.slice(start, end + 1));
}

/** 第 2 層：交給模型判斷剩下嘅有冇同一件事。失敗時原樣返回（唔阻斷主流程）。 */
export async function collapseByModel(items) {
  if (items.length < 2) return items;
  const list = items
    .map((i) => `- id: ${i.id}\n  標題: ${i.title}\n  來源: ${i.source?.name ?? "?"}\n  摘要: ${(i.summary ?? "").slice(0, 180)}`)
    .join("\n");
  const system = `你是內容排程編輯。下面每條是一則已入選的新聞，各有 id、標題、來源、摘要。請找出報導同一件事的條目並歸為一組。

規則：
- 只有真正同一件事（同一主體、同一動作、同一批對象）才算一組。同一間公司、同一日、同一範疇不算。
- 一個發布與它之後的評測、回應、跟進，不算同一件事；但同一批發布內的多個型號算同一件。
- 每條必須恰好出現在一個組裡，不可以遺漏。
- 全部不同時，每條各自一組。

只輸出 JSON，不要解釋：{"groups":[["id1","id2"],["id3"]]}`;
  try {
    const r = await chat({ system, user: list, maxTokens: 1200, temperature: 0 });
    const ids = new Set(items.map((i) => i.id));
    const seen = new Set();
    const out = [];
    for (const g of extractJson(r.content).groups ?? []) {
      const members = (Array.isArray(g) ? g : []).filter((id) => ids.has(id) && !seen.has(id));
      if (!members.length) continue;
      for (const id of members) seen.add(id);
      const picked = members.map((id) => items.find((i) => i.id === id)).sort(byScore)[0];
      out.push(picked);
      if (members.length > 1) {
        console.log(`  [model] 合併 ${members.length} 條 → 保留 ${picked.score} 分《${picked.title}》`);
      }
    }
    // 模型漏掉嘅一律保留，寧可多一條都唔好漏新聞。
    for (const i of items) if (!seen.has(i.id)) out.push(i);
    return out.sort(byScore);
  } catch (e) {
    console.log(`  [model] 歸併失敗，改為全部保留：${String(e.message).slice(0, 120)}`);
    return items;
  }
}
