// 內容生產線的共用設定。
// 密鑰不重複填：預設直接讀自架 AIHOT 的 .env（可用 AIHOT_ENV 指向別的檔案）。
import { readFileSync } from "node:fs";
import path from "node:path";

const AIHOT_DIR = process.env.AIHOT_DIR ?? "C:\\Users\\Jason\\aihot";

/** 極簡 KEY=VALUE 解析（夠用即可；值內可以有 =）。 */
function loadEnvFile(file) {
  const out = {};
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const envFile = process.env.AIHOT_ENV ?? path.join(AIHOT_DIR, ".env");
const fileEnv = loadEnvFile(envFile);

function pick(name, fallback) {
  return process.env[name] ?? fileEnv[name] ?? fallback;
}

const databaseUrl = pick("DATABASE_URL", "");
let db = null;
try {
  const u = new URL(databaseUrl);
  db = {
    host: u.hostname,
    port: u.port || "5432",
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ""),
  };
} catch {
  db = null;
}

export const config = {
  aihotDir: AIHOT_DIR,
  envFile,
  /** 本機自架 AIHOT 的讀取層（伺服器對伺服器）。 */
  aihotBase: pick("AIHOT_BASE", "http://127.0.0.1:3011"),
  /** 後台自我檢查用（只在本機向本機登入，唔會外傳）。 */
  adminPassword: pick("ADMIN_PASSWORD", ""),
  llm: {
    baseUrl: pick("LLM_BASE_URL", "https://api.deepseek.com/v1"),
    apiKey: pick("LLM_API_KEY", ""),
    model: pick("LLM_MODEL", "deepseek-flash"),
    extra: JSON.parse(pick("LLM_EXTRA_JSON", "{}") || "{}"),
  },
  /** 只讀連線資訊，用來查 AIHOT 自己的事件聚簇（事實分組）。 */
  db,
  psql: process.env.PSQL ?? "C:\\Users\\Jason\\pgsql17\\pgsql\\bin\\psql.exe",
  /** 媒體工具。ffmpeg 9.0.2 essentials，已對官方 SHA256 驗證過。 */
  ffmpeg: process.env.FFMPEG ?? "C:\\Users\\Jason\\ffmpeg\\ffmpeg-9.0.2-essentials_build\\bin\\ffmpeg.exe",
  ffprobe: process.env.FFPROBE ?? "C:\\Users\\Jason\\ffmpeg\\ffmpeg-9.0.2-essentials_build\\bin\\ffprobe.exe",
  /**
   * 燒字幕用的字型目錄。**必須用專用目錄，唔可以指去 C:\Windows\Fonts** ——
   * 實測指去整個 Fonts 會撞到一堆舊 bitmap .fon，libass 讀 metadata 失敗而整個 filter 死。
   */
  subtitleFontsDir: process.env.SUBTITLE_FONTS_DIR ?? path.join(import.meta.dirname, "assets", "fonts"),
  subtitleFontName: process.env.SUBTITLE_FONT_NAME ?? "Microsoft JhengHei",
  /** 配音（edge-tts，免費雲端，已審查後離線安裝）。 */
  tts: {
    python: process.env.PYTHON ?? path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Python", "Python312", "python.exe"),
    /**
     * 配音聲線。
     *
     * **必須同主播性別一致**（2026-10-11 用戶指示：「女主播要用女音」）。
     * 現時主播（`assets/presenter/presenter.png`）係女性，所以用女聲 HiuMaan。
     *
     * 三把聲實測語速（同一段 264 字文字，響度已統一到出片標準）：
     *   男聲 WanLung 285 字/分　女聲 HiuMaan 280 字/分　女聲 HiuGaai 218 字/分
     * HiuGaai 慢 23% —— 即係同樣 60 秒只塞得落 218 字，內容密度少四分一。
     * 所以預設揀 **HiuMaan**（同 WanLung 幾乎同速，換聲唔會影響稿長）。
     * 換聲一定要同步改 `charsPerMinute`，否則所有稿都會偏長或偏短。
     *
     * zh-HK-WanLungNeural（男）／zh-HK-HiuMaanNeural（女）／zh-HK-HiuGaaiNeural（女，較慢）
     */
    voice: process.env.TTS_VOICE ?? "zh-HK-HiuMaanNeural",
    /**
     * 實測語速（字/分鐘），用來把目標秒數換算成目標字數。
     * 2026-10-07 實測 286 字：WanLung 291、HiuMaan 284、HiuGaai 222。
     * 2026-10-07 另一次實測 264 字：WanLung 285、HiuMaan 280、HiuGaai 218。
     * 兩次比例一致（HiuMaan ≈ WanLung × 0.976），所以由 291 換算得 284。
     */
    charsPerMinute: Number(process.env.TTS_CHARS_PER_MIN ?? "284"),
    /** 目標片長（秒）。60 = YouTube Shorts／TikTok 友好。 */
    targetSeconds: Number(process.env.TTS_TARGET_SECONDS ?? "60"),
  },
  outDir: process.env.OUT_DIR ?? path.join(import.meta.dirname, "out"),
};

export function assertReady() {
  const missing = [];
  if (!config.llm.apiKey) missing.push(`LLM_API_KEY（讀自 ${config.envFile}）`);
  if (missing.length) {
    console.error("設定不全，缺少：\n  - " + missing.join("\n  - "));
    process.exit(1);
  }
}
