#!/usr/bin/env node
// 上游能力自檢：一次驗證 AIHOT 引擎是否齊備（目標要求嘅每一項）。
//
//   node check-upstream.mjs
//
// 檢查：採集 / 精選 / 聚簇 / 熱點 / 日報·週報·月報 / 主題 / 搜索 / Agent(MCP) / 後台
// 全部只讀本機自架實例；後台登入只用本機 .env 的 ADMIN_PASSWORD，唔會外傳。
import { config } from "./config.mjs";

const base = config.aihotBase;
const results = [];

function record(name, level, detail) {
  results.push({ name, level, detail });
}

async function getJson(path) {
  const res = await fetch(new URL(path, base), { headers: { accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 120)}`);
  return JSON.parse(text);
}

// ── 1. 採集 ────────────────────────────────────────────────────────────────
try {
  const s = await getJson("/api/site/stats");
  record("採集", s.sources > 0 ? "ok" : "warn", `${s.sources} 個信源、${s.items} 條收錄、今日新增 ${s.day?.collected ?? "?"}`);
} catch (e) {
  record("採集", "fail", String(e.message));
}

// ── 2. 精選 ────────────────────────────────────────────────────────────────
try {
  const j = await getJson("/api/v1/items?mode=selected&limit=3&window=7d");
  record("精選", j.items.length ? "ok" : "warn", `${j.items.length} 條（示例：${j.items[0]?.title?.slice(0, 24) ?? "—"}）`);
} catch (e) {
  record("精選", "fail", String(e.message));
}

// ── 3. 聚簇（同一件事的多篇報導合成一組） ─────────────────────────────────
try {
  const tl = await getJson("/api/site/timeline");
  const grouped = (tl.cards ?? []).filter((c) => c.group?.reportCount > 1);
  record("聚簇", grouped.length ? "ok" : "warn",
    grouped.length ? `${grouped.length} 組多來源事件（最多 ${Math.max(...grouped.map((c) => c.group.reportCount))} 篇）` : "暫未見多來源合併");
} catch (e) {
  record("聚簇", "fail", String(e.message));
}

// ── 4. 熱點 ────────────────────────────────────────────────────────────────
try {
  const h = await getJson("/api/v1/hot-topics");
  record("熱點", h.count > 0 ? "ok" : "warn", `${h.count} 條；首位：${h.items?.[0]?.title?.slice(0, 28) ?? "—"}`);
} catch (e) {
  record("熱點", "fail", String(e.message));
}

// ── 5. 日報 / 週報 / 月報 ─────────────────────────────────────────────────
for (const [label, path] of [
  ["日報", "/api/v1/dailies/latest"],
  ["週報", "/api/site/reports/weekly/latest-page"],
  ["月報", "/api/site/reports/monthly/latest-page"],
]) {
  try {
    const j = await getJson(path);
    const has = Boolean(j.report ?? j.items?.length ?? j.date ?? j.key);
    record(label, has ? "ok" : "pending", has ? "已出刊" : "未出刊（窗口未到）");
  } catch (e) {
    // 未出刊時上游會回 404，屬正常狀態，唔算故障
    if (/404/.test(String(e.message))) record(label, "pending", "未出刊（窗口未到）");
    else record(label, "fail", String(e.message).slice(0, 80));
  }
}

// ── 6. 主題 ────────────────────────────────────────────────────────────────
try {
  const t = await getJson("/api/site/topics");
  const withContent = (t.topics ?? []).filter((x) => x.total > 0);
  record("主題", t.topics?.length ? "ok" : "warn", `${t.topics.length} 個主題，${withContent.length} 個有內容`);
} catch (e) {
  record("主題", "fail", String(e.message));
}

// ── 7. 搜索 ────────────────────────────────────────────────────────────────
try {
  const j = await getJson("/api/v1/items?q=AI&limit=5");
  record("搜索", j.items?.length ? "ok" : "warn", `關鍵詞「AI」命中 ${j.items?.length ?? 0} 條`);
} catch (e) {
  record("搜索", "fail", String(e.message));
}

// ── 8. Agent 接入（MCP） ──────────────────────────────────────────────────
async function mcp(body, sessionId) {
  const res = await fetch(new URL("/api/mcp", base), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // 回應可能是 JSON 或 SSE（data: {...}）
  const payload = text.startsWith("event:") || text.startsWith("data:")
    ? JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "{}")
    : JSON.parse(text || "{}");
  return { payload, sessionId: res.headers.get("mcp-session-id"), status: res.status };
}
try {
  const init = await mcp({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "content-line-check", version: "1.0" } },
  });
  const serverName = init.payload?.result?.serverInfo?.name ?? "(未知)";
  const list = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, init.sessionId);
  const tools = list.payload?.result?.tools ?? [];
  // 真正呼叫一個工具，證明唔止列得出、亦叫得通
  const call = tools.length
    ? await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: tools[0].name, arguments: {} } }, init.sessionId)
    : null;
  const callOk = Boolean(call && !call.payload?.error);
  record("Agent（MCP）", tools.length && callOk ? "ok" : tools.length ? "warn" : "fail",
    `伺服器 ${serverName}、${tools.length} 個工具${tools.length ? `（${tools.slice(0, 4).map((t) => t.name).join(", ")}…）` : ""}${callOk ? "、呼叫成功" : ""}`);
} catch (e) {
  record("Agent（MCP）", "fail", String(e.message).slice(0, 90));
}

// ── 9. 後台 ────────────────────────────────────────────────────────────────
try {
  if (!config.adminPassword) throw new Error("AIHOT .env 冇 ADMIN_PASSWORD");
  const res = await fetch(new URL("/api/auth/password", base), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: config.adminPassword, return: "/admin" }),
    redirect: "manual",
  });
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  if (!cookie) throw new Error(`登入冇取得 session（HTTP ${res.status}）`);
  const meRes = await fetch(new URL("/api/admin/me", base), { headers: { cookie } });
  const me = await meRes.json();
  record("後台", meRes.ok && me?.csrf ? "ok" : "fail", meRes.ok ? `已登入：${me.name}${me.dev ? "（dev 身分）" : ""}，取得 CSRF` : `HTTP ${meRes.status}`);
} catch (e) {
  record("後台", "fail", String(e.message).slice(0, 90));
}

// ── 輸出 ──────────────────────────────────────────────────────────────────
const icon = { ok: "✅", warn: "⚠️ ", pending: "⏳", fail: "❌" };
console.log(`\n=== AIHOT 上游能力自檢　${new Date().toISOString()} ===\n`);
for (const r of results) console.log(`${icon[r.level]} ${r.name.padEnd(12, "　")} ${r.detail}`);
const bad = results.filter((r) => r.level === "fail").length;
const pending = results.filter((r) => r.level === "pending").length;
console.log(`\n共 ${results.length} 項：${results.length - bad - pending} 正常、${pending} 待出刊、${bad} 故障`);
process.exit(bad ? 1 : 0);
