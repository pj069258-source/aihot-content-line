// 本機 ComfyUI HTTP API 用戶端（只連 127.0.0.1，唔會對外連線）。
//
// 為何自己寫而唔引入套件：整條流程只需要 4 個端點（/prompt、/history、/view、/free），
// 幾十行寫完。自己寫零依賴、可以逐行審查；引入第三方套件反而多一個未審查嘅表面。

const BASE = `http://${process.env.COMFY_HOST ?? "127.0.0.1"}:${process.env.COMFY_PORT ?? "8188"}`;

export const COMFY_BASE = BASE;

async function getJson(p, timeoutMs = 30000) {
  const res = await fetch(`${BASE}${p}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`ComfyUI ${p} → HTTP ${res.status}`);
  return res.json();
}

/** ComfyUI 是否在線，順便回報可用 VRAM 同系統內存（GB）。 */
export async function comfyStats() {
  const j = await getJson("/system_stats", 8000);
  const d = j.devices?.[0] ?? {};
  const gb = (b) => Math.round(((b ?? 0) / 1024 ** 3) * 10) / 10;
  return {
    vramFreeGb: gb(d.vram_free),
    vramTotalGb: gb(d.vram_total),
    ramFreeGb: gb(j.system?.ram_free),
    ramTotalGb: gb(j.system?.ram_total),
  };
}

/**
 * 生成前防 OOM 守門：VRAM 或內存唔夠就先叫 ComfyUI 卸載模型，再複查。
 * 實測踩過：連續生成多段後 PyTorch 會攬住記憶體，第 7 段直接 CUDA OOM。
 * 回傳複查後的統計；仍未達標時由呼叫者決定拋錯（計入重試）定警告。
 */
export async function ensureHeadroom({ minVramGb = 10, minRamGb = 6 } = {}) {
  let st = await comfyStats();
  if (st.vramFreeGb < minVramGb || st.ramFreeGb < minRamGb) {
    console.log(`   ⚠ 記憶體偏低（VRAM 空 ${st.vramFreeGb} GB / 內存空 ${st.ramFreeGb} GB），先叫 ComfyUI 卸載模型…`);
    await freeVram();
    await new Promise((r) => setTimeout(r, 3000));
    st = await comfyStats();
    console.log(`   ↻ 卸載後：VRAM 空 ${st.vramFreeGb} GB / 內存空 ${st.ramFreeGb} GB`);
  }
  return st;
}

/**
 * 叫 ComfyUI 卸載模型、放走 VRAM。
 * 為何需要：H3 峰值實測 42.8 GB，本機 27B 語言模型亦要十幾 GB，
 * 兩者**唔可以同時常駐**。跑生成之前先叫佢讓路。
 */
export async function freeVram() {
  const res = await fetch(`${BASE}/free`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ unload_models: true, free_memory: true }),
    signal: AbortSignal.timeout(60000),
  });
  return res.ok;
}

/** 佇列狀態。用來分辨「排緊隊」同「卡死咗」——盲等係唔可以接受嘅。 */
export async function queueState() {
  const j = await getJson("/queue", 15000);
  return { running: (j.queue_running ?? []).length, pending: (j.queue_pending ?? []).length };
}

/** 送出一個 API 格式工作，回傳 prompt_id。失敗會拋出帶節點錯誤嘅例外（唔會靜靜地失敗）。 */
export async function submit(workflow, clientId = "content-line") {
  const res = await fetch(`${BASE}/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`ComfyUI /prompt 回應唔係 JSON：${text.slice(0, 300)}`);
  }
  if (!res.ok || json.error) {
    const nodes = json.node_errors ? `　節點錯誤：${JSON.stringify(json.node_errors).slice(0, 600)}` : "";
    throw new Error(`ComfyUI 拒絕工作（HTTP ${res.status}）：${JSON.stringify(json.error ?? json).slice(0, 500)}${nodes}`);
  }
  return json.prompt_id;
}

export async function history(promptId) {
  const j = await getJson(`/history/${encodeURIComponent(promptId)}`, 30000);
  return j[promptId] ?? null;
}

/**
 * 由 history 產出抓出可下載嘅檔案。
 * 唔同 Save 節點用唔同 key（`images`／`gifs`／`videos`），所以唔硬編碼 key，逐層搵。
 */
export function filesOf(entry) {
  const out = [];
  for (const node of Object.values(entry?.outputs ?? {})) {
    for (const v of Object.values(node ?? {})) {
      if (!Array.isArray(v)) continue;
      for (const f of v) if (f && typeof f === "object" && typeof f.filename === "string") out.push(f);
    }
  }
  return out;
}

export async function download(file) {
  const q = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder ?? "",
    type: file.type ?? "output",
  });
  const res = await fetch(`${BASE}/view?${q}`, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error(`下載 ${file.filename} → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * 上傳檔案到 ComfyUI 嘅 `input` 目錄，回傳之後喺 `LoadImage`／`LoadAudio` 用嘅名稱。
 *
 * 為何要呢個：圖生視頻要交來源圖、音頻錨定要交音頻檔。
 * ComfyUI 只有一個 `/upload/image` 端點，但佢實際上收任何檔案類型
 * （前端上傳音頻都係行呢個），所以音頻一樣用呢個端點。
 * 只接受 multipart，所以用 Node 內建嘅 FormData／Blob（Node 18+ 有，唔需要額外套件）。
 */
export async function uploadFile(buf, filename) {
  const fd = new FormData();
  fd.append("image", new Blob([buf]), filename);
  fd.append("overwrite", "true");
  const res = await fetch(`${BASE}/upload/image`, {
    method: "POST",
    body: fd,
    signal: AbortSignal.timeout(300000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`上傳 ${filename} → HTTP ${res.status}：${text.slice(0, 200)}`);
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`上傳回應唔係 JSON：${text.slice(0, 200)}`);
  }
  return j.subfolder ? `${j.subfolder}/${j.name}` : j.name;
}

/** 向後兼容：圖片上傳。 */
export const uploadImage = uploadFile;

/**
 * 列出 ComfyUI `input` 目錄內嘅音頻檔（確認上傳成功用）。
 *
 * 為何要處理兩種格式：ComfyUI 嘅 combo 輸入有兩代寫法 ——
 *   舊版（例如 CheckpointLoaderSimple）：`[["a.mp3","b.mp3"], {…}]`
 *   新版 V3（例如 LoadAudio）：`["COMBO", { options: ["a.mp3"], audio_upload: true }]`
 * 實測踩過：只讀 `[0]` 喺新版會攞到字串 `"COMBO"`，之後 `.slice()` 就爆
 * `files.slice(...).join is not a function`。所以兩種都要試。
 */
export async function inputFiles() {
  const j = await getJson("/object_info/LoadAudio", 30000);
  const spec = j?.LoadAudio?.input?.required?.audio;
  if (!Array.isArray(spec)) return [];
  if (Array.isArray(spec[0])) return spec[0];
  if (Array.isArray(spec[1]?.options)) return spec[1].options;
  return [];
}

/**
 * 等一件工作完成。
 *
 * 為何輪詢而唔用 websocket：輪詢幾行寫完、出錯面少；我哋要嘅係「完成後嘅成品」，
 * 唔係逐格進度。每 15 秒查一次，順便報佇列狀態，卡住嘅時候睇得出係排隊定死咗。
 * 逾時一定要有：H3 一件 5 秒片段實測 3.3–3.8 分鐘，但卡死嘅時候唔可以無限等。
 */
export async function waitFor(promptId, { timeoutMs = 25 * 60 * 1000, onTick } = {}) {
  const t0 = Date.now();
  for (;;) {
    const entry = await history(promptId);
    if (entry) {
      const st = entry.status ?? {};
      if (st.status_str === "error") {
        const msgs = (st.messages ?? [])
          .filter((m) => m?.[0] === "execution_error")
          .map((m) => JSON.stringify(m[1]).slice(0, 400));
        throw new Error(`ComfyUI 執行錯誤：${msgs.join(" ") || "（冇細節）"}`);
      }
      if (st.completed === true || filesOf(entry).length) return entry;
    }
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`等待超時（${Math.round(timeoutMs / 60000)} 分鐘仍未完成）`);
    }
    let q = { running: 0, pending: 0 };
    try {
      q = await queueState();
    } catch {
      /* 查唔到佇列唔算致命 */
    }
    onTick?.({ elapsedMs: Date.now() - t0, ...q });
    await new Promise((r) => setTimeout(r, 15000));
  }
}
