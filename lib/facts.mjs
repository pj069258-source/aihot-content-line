// 讀取 AIHOT 自己的「事實分組」（同一件事的多篇報導）。
//
// 為何要繞過 HTTP API 直接查 DB：實測發現 /api/v1/items 同 /api/v1/selected/snapshot
// 都唔提供分組，/api/site/timeline 只在「非代表稿」上給 group.factId（代表稿係 null），
// 唔足以去重。fact_articles 係唯一可靠來源。
// 只讀，不寫；AIHOT 本體保持原裝。
import { spawnSync } from "node:child_process";
import { config } from "../config.mjs";

function psqlJson(sql) {
  if (!config.db) throw new Error("DATABASE_URL 無法解析（檢查 AIHOT 的 .env）");
  const r = spawnSync(
    config.psql,
    [
      "-h", config.db.host,
      "-p", config.db.port,
      "-U", config.db.user,
      "-d", config.db.database,
      "-A", "-t", "-q",
      "-c", `select json_agg(t) from (${sql}) t`,
    ],
    {
      env: { ...process.env, PGPASSWORD: config.db.password, PGCLIENTENCODING: "UTF8" },
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (r.status !== 0) throw new Error(`psql 失敗：${(r.stderr || "").slice(0, 300)}`);
  const out = (r.stdout ?? "").trim();
  if (!out || out === "") return [];
  return JSON.parse(out);
}

/**
 * article_id → { factId, factTitle, reports }
 * 一個 fact 有幾多篇報導，用 reports 表示；未分組的條目唔會出現在 map 裏。
 */
export function factMap() {
  const rows = psqlJson(`
    select fa.article_id, fa.fact_id, f.title as fact_title,
           (select count(*) from fact_articles x where x.fact_id = fa.fact_id) as reports
    from fact_articles fa
    left join facts f on f.id = fa.fact_id
  `);
  const map = new Map();
  for (const r of rows) {
    map.set(r.article_id, {
      factId: r.fact_id,
      factTitle: r.fact_title,
      reports: Number(r.reports) || 1,
    });
  }
  return map;
}
