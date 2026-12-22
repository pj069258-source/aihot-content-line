#!/usr/bin/env node
// 日報映射測試：`dailyItems()` 同 `usableMaterial()`。
//
//   node test-daily.mjs
//
// 為何要測：匯總稿係「上游日報 → 我哋嘅片」嘅唯一橋樑，而佢只喺
// **引擎真嘅出咗日報之後**才會行到（未出刊時會 fallback 落精選）。
// 即係話日常根本測唔到 —— 一旦欄位對唔上，匯總稿會靜默降級成「有標題冇內容」，
// 而所有自動檢查都仍然係綠色。
//
// 輸入形狀係照引擎原始碼砌嘅（packages/backend/src/publication/reports.ts
// 嘅 dailyWithNotes().body，經 /api/v1/dailies/latest 回傳）。
// 引擎更新之後跑一次，就可以即刻知有冇改動過介面。
import { dailyItems, usableMaterial, beijingDateOf, materialDateOf } from "./lib/aihot.mjs";

const payload = {
  schemaVersion: 1,
  report: {
    date: "2026-10-08",
    generatedAt: "2026-10-08T00:00:00.000Z",
    windowStart: "2026-10-07T00:00:00.000Z",
    windowEnd: "2026-10-08T00:00:00.000Z",
    links: { aihot: "https://example.test/daily/2026-10-08" },
    attribution: { text: "..." },
    lead: { title: "T1 領頭新聞", leadParagraph: "領頭導語。" },
    sections: [
      {
        label: "模型與研究",
        items: [
          // 同 lead 同名：要合併而唔可以蓋成空（保留 source／links）
          { title: "T1 領頭新聞", summary: "第一條摘要。", source: { name: "The Verge" }, links: { aihot: "A1", original: "https://o1.test" }, attribution: {} },
          { title: "T2 第二條", summary: "第二條摘要。", source: { name: "Google DeepMind" }, links: { aihot: "A2", original: "https://o2.test" }, attribution: {} },
        ],
      },
      {
        label: "行業動態",
        items: [{ title: "T3 第三條", summary: "第三條摘要。", source: { name: "TechCrunch" }, links: { aihot: "A3", original: "https://o3.test" }, attribution: {} }],
      },
    ],
    // flashes 冇 summary（引擎原始碼確認）—— 要排最後
    flashes: [{ title: "F1 快訊", source: { name: "Ars Technica" }, links: { aihot: "A4", original: "https://o4.test" }, publishedAt: "2026-10-07T20:00:00.000Z", attribution: {} }],
  },
};

let fail = 0;
const check = (label, cond, detail = "") => {
  console.log(`  ${cond ? "✅" : "❌"} ${label}${detail ? `　${detail}` : ""}`);
  if (!cond) fail++;
};

console.log("\n=== 日報映射測試 ===\n");
const items = dailyItems(payload);
items.forEach((it, i) => console.log(`  ${i + 1}. ${it.title}　來源=${it.source?.name ?? "（無）"}　摘要=${(it.summary ?? "").slice(0, 12) || "（無）"}`));

console.log("\n[攤平 dailyItems()]");
check("條數正確（lead + 2 分節 + 1 快訊，同名合併 = 4）", items.length === 4, `實際 ${items.length}`);
check("lead 排第一", items[0]?.title === "T1 領頭新聞");
check("lead 嘅摘要用 leadParagraph", items[0]?.summary === "領頭導語。", `實際「${items[0]?.summary}」`);
check("lead 補返來源（同名合併，冇蓋成空）", items[0]?.source?.name === "The Verge", `實際「${items[0]?.source?.name}」`);
check("lead 補返原文連結", items[0]?.links?.original === "https://o1.test", `實際「${items[0]?.links?.original}」`);
check("分節次序保持（T2 先過 T3）", items[1]?.title === "T2 第二條" && items[2]?.title === "T3 第三條");
check("快訊排最後", items[3]?.title === "F1 快訊");
check("快訊確實冇摘要", !(items[3]?.summary ?? "").trim());
check("全部標記 fromDaily", items.every((i) => i.fromDaily));
check("stage1b 嘅日報分支會啟動（需要 ≥2）", items.length >= 2);

console.log("\n[材料過濾 usableMaterial()]");
const rich = usableMaterial(items);
check("略走冇摘要嘅快訊（3 條有摘要 ≥2）", rich.length === 3, `實際 ${rich.length}`);
check("保留嘅全部都有摘要", rich.every((it) => String(it.summary ?? "").trim().length > 0));
check("冇摘要嘅材料不足 2 條時唔過濾（唯有用返全部）", usableMaterial(items.slice(3)).length === 1);
check("空陣列唔會爆", usableMaterial([]).length === 0);

console.log("\n[匯總稿命名 materialDateOf()]");
// 情境：材料係前一晚（10-07）採集，但「今日」已經係 10-08 00:00–08:00 之間。
// 如果命名用「今日」就會佔用 2026-10-08-roundup，令 08:00 之後嘅真日報匯總稿被永久跳過。
const picks = [
  { title: "A", discoveredAt: "2026-10-07T12:16:28+08:00" },
  { title: "B", discoveredAt: "2026-10-07T13:26:41+08:00" },
];
const named = materialDateOf(picks, "2026-10-08");
check("用材料日期而唔係今日（避免佔用當日 -roundup 名）", named === "2026-10-07", `實際 ${named}`);
check("取最新嗰條嘅日期", materialDateOf([{ discoveredAt: "2026-10-05T01:00:00+08:00" }, { discoveredAt: "2026-10-07T23:30:00+08:00" }], "x") === "2026-10-07");
check("材料冇日期就用 fallback", materialDateOf([{ title: "冇日期" }], "2026-10-08") === "2026-10-08");
check("空材料用 fallback", materialDateOf([], "2026-10-08") === "2026-10-08");
check("北京時區換日正確（UTC 10-07 20:00 = 北京 10-08 04:00）", beijingDateOf("2026-10-07T20:00:00Z") === "2026-10-08", `實際 ${beijingDateOf("2026-10-07T20:00:00Z")}`);
check("時區邊界：UTC 10-07 15:59 = 北京 10-07 23:59", beijingDateOf("2026-10-07T15:59:00Z") === "2026-10-07");
check("壞日期回 null", beijingDateOf("唔係日期") === null);

console.log(`\n${fail === 0 ? "✅ 全部通過" : `❌ ${fail} 項失敗`}\n`);
process.exit(fail ? 1 : 0);