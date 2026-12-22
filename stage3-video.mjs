#!/usr/bin/env node
// 第 3 環：配音 + 字幕 + 標題 + AI 披露 → mp4
//
//   node stage3-video.mjs                      # out/voice 全部
//   node stage3-video.mjs --limit 1
//   node stage3-video.mjs --size 1920x1080     # 橫式長片；預設 1080x1920 直式 Shorts
//   node stage3-video.mjs --base <檔名不含副檔>
//   node stage3-video.mjs --bg ai              # 用本機生成嘅 AI 抽象背景（第 1 層）
//
// 產出在 out/video/：<同名>.mp4（可直接上傳）、<同名>.description.txt（說明欄：來源、披露、標籤）
//
// 畫面構成（由下而上）：深色背景 → 頂部標題 → 中下字幕 → 底部來源與 AI 披露。
// 字幕由 edge-tts 產生嘅 .srt 燒入，字型用 assets/fonts（唔可以用 C:\Windows\Fonts，見 README）。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "./config.mjs";
import { srtToAss } from "./lib/srt-to-ass.mjs";
import { wrapCjk, wrapBalanced, wrapWidthFor, blockHeight, FONT_LINE_FACTOR } from "./lib/text.mjs";
import { LOUDNESS, measureLoudness, loudnormFilter, loudnormDynamicFilter, peakTrimDb } from "./lib/audio.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}

const limit = Number(arg("limit", "0"));
const baseArg = arg("base", null);
const only = baseArg ? new Set(baseArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
const size = arg("size", "1080x1920");
const [W, H] = size.split("x").map(Number);
if (!W || !H) {
  console.error("--size 格式應為 闊x高，例如 1080x1920");
  process.exit(1);
}
const vertical = H > W;

/**
 * 背景模式：`plain`（預設，純深藍）或 `motion`（慢速抽象動態）。
 * 刻意做成可切換而唔係直接改死模板 —— 因為「動態背景會唔會令字幕更難讀、
 * 檔案大幾多」要用實測數字同你嘅觀感去決定，唔應該我一個人拍板。
 */
/**
 * 背景模式，**預設 `brand`**（2026-10-11 起）：
 *   brand  = 靜態品牌漸變 + 暗角 + 品牌色條 + 標題淡入（第 1 層：畫面）
 *   ai     = 本機生成嘅 AI 抽象背景（gen-ai-bg.mjs 產出），配文字遮罩
 *   presenter = 本機生成嘅 AI 虛擬主播口播片（gen-presenter-full.mjs 產出）
 *   plain  = 原本嘅純深藍（舊版；`--bg plain` 可以還原）
 *   static = 靜態漸變 + 暗角（冇色條）
 *   soft   = 慢速動態漸變 + 暗角
 *   motion = 慢速動態漸變 + 移動網格 + 暗角
 *
 * 實測成本（同一條 60 秒稿）：plain 101 kbps / static 436 / brand 465 / soft 1,167 / motion 1,267。
 * 即係「會動嘅漸變」本身就貴（平滑漸變每格微變 → 色帶 → 碼率暴漲），
 * 所以品牌感用**靜態**漸變 + 細面積動態（色條、標題淡入）去做，成本低一大截。
 *
 * `ai` 模式同上面幾個唔同層次：畫面係本機（RTX 4090）用 MiniMax H3 生成嘅抽象視覺，
 * 按旁白逐句切換。搵唔到已生成嘅背景檔就**大聲**退回 `brand`，唔會靜靜地出一條冇 AI 視覺嘅片。
 */
const bg = arg("bg", "brand");
if (!["plain", "static", "soft", "motion", "brand", "ai", "presenter"].includes(bg)) {
  console.error("--bg 只接受 plain、static、soft、motion、brand、ai 或 presenter");
  process.exit(1);
}
// 背景模式判斷放喺模組層：一次算好，唔喺每條稿重算。
// 更重要係避免「先用後定義」—— 我今次就係因為把 bgBrand 放喺 loop 內部，
// 而 chain 喺佢之前用，踩咗 TDZ（`Cannot access 'bgBrand' before initialization`）。
// README 第 10 條已經記載過同類錯誤，呢次係第三次。
const bgMotion = bg === "motion";
const bgSoft = bg === "soft";
const bgStatic = bg === "static";
const bgBrand = bg === "brand";
const bgAi = bg === "ai";
const bgPresenter = bg === "presenter";
/**
 * 主播資產目錄（專案根目錄下，**唔喺 out/ 內**）。
 * 因為主播係跨集數共用嘅頻道資產 —— 同一張臉、同一段動作片，唔應該跟某一條稿走。
 */
const presenterDir = path.join(import.meta.dirname, "assets", "presenter");

const voiceDir = path.join(config.outDir, "voice");
const videoDir = path.join(config.outDir, "video");
const tmpDir = path.join(config.outDir, ".tmp");
mkdirSync(videoDir, { recursive: true });
mkdirSync(tmpDir, { recursive: true });

/** ffmpeg filter 參數內嘅路徑：用正斜線，並把冒號轉義。 */
const fpath = (p) => p.replace(/\\/g, "/").replace(/:/g, "\\:");

/**
 * 平滑垂直遮罩：用多條幼 `drawbox` 疊出漸變，兩端淡入淡出、中間實。
 *
 * 為何唔用單一塊 `drawbox`：硬邊會喺畫面睇到一條明顯嘅長方形色塊
 * （實際抽格睇到，似貼上去嘅紙），唔似刻意設計。漸變睇落自然得多，
 * 成本幾乎一樣（18 條 drawbox 對 1080×1920 嚟講可以忽略）。
 *
 * 為何要遮罩本身：AI 背景係流動、有高光嘅，任何一格都可能比周圍亮好多。
 * 字幕讀唔清只係難睇，但**披露句讀唔清就係標識義務嘅實質缺口** ——
 * 唔可以靠「睇落應該夠暗」去賭，要用遮罩把對比度下限鎖死。
 */
const smooth = (x) => {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
};
function gradientScrim(y, h, maxAlpha, rampFrac = 0.3, steps = 18) {
  const parts = [];
  const band = h / steps;
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) / steps;
    const a = maxAlpha * Math.min(smooth(t / rampFrac), smooth((1 - t) / rampFrac));
    if (a < 0.012) continue;
    parts.push(
      `drawbox=x=0:y=${Math.round(y + i * band)}:w=iw:h=${Math.ceil(band) + 1}:color=0x08111C@${a.toFixed(3)}:t=fill`,
    );
  }
  return parts;
}

/** 讀 <base>.md 攞標題同標籤。匯總稿可能有多個來源，要一齊列出。 */
function readMeta(base) {
  const md = path.join(config.outDir, `${base}.md`);
  if (!existsSync(md)) return { title: base, tags: "", source: "", original: "" };
  const text = readFileSync(md, "utf8");
  const title = (text.split(/\r?\n/).find((l) => l.startsWith("# ")) ?? "").replace(/^#\s*/, "").trim() || base;
  const tagSection = (text.split(/^## 標籤\s*$/m)[1] ?? "").split(/^---/m)[0] ?? "";
  const tags = tagSection.trim().split(/\r?\n/)[0].trim();
  const sources = [...text.matchAll(/^- 來源媒體：(.+)$/gm)].map((m) => m[1].trim());
  const originals = [...text.matchAll(/^- 原文連結：(.+)$/gm)].map((m) => m[1].trim());
  // 匯總稿有多個來源：要逐條配對，說明欄才可以逐條列出（唔可以只寫「見說明欄」）
  const pairs = [];
  for (let i = 0; i < Math.max(sources.length, originals.length); i++) {
    pairs.push({ source: sources[i] ?? "", url: originals[i] ?? "" });
  }
  return {
    title,
    tags,
    pairs,
    source: sources.length > 1 ? `${sources.length} 個來源` : sources[0] ?? "",
    original: originals.length > 1 ? `${originals.length} 條原文連結（見下方清單）` : originals[0] ?? "",
  };
}

function probe(file) {
  const r = spawnSync(config.ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
  return Number((r.stdout || "0").trim()) || 0;
}

/** 量度個別 stream 時長（偵測「影片比聲音長」的凍結尾）。 */
function probeStream(file, kind) {
  const r = spawnSync(
    config.ffprobe,
    ["-v", "error", "-select_streams", `${kind}:0`, "-show_entries", "stream=duration", "-of", "csv=p=0", file],
    { encoding: "utf8" },
  );
  return Number((r.stdout || "0").trim().split("\n")[0]) || 0;
}

/** 讀音頻 stream 嘅取樣率，確認編碼參數真嘅落咗去（唔信 filter，要量）。 */
function probeAudioSampleRate(file) {
  const r = spawnSync(config.ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate", "-of", "csv=p=0", file], {
    encoding: "utf8",
  });
  return Number((r.stdout || "0").trim()) || 0;
}

// 響度量度同正規化（measureLoudness、loudnormFilter、LOUDNESS）已抽去 lib/audio.mjs，
// 同聲音樣本共用同一套標準 —— 唔可以各自一套。

let bases = readdirSync(voiceDir).filter((f) => f.endsWith(".mp3")).map((f) => f.replace(/\.mp3$/, "")).sort();
if (only) bases = bases.filter((b) => only.has(b));
if (limit > 0) bases = bases.slice(0, limit);
if (!bases.length) {
  console.log("out/voice 內冇 .mp3，先跑 stage2-voice.mjs。");
  process.exit(0);
}

const font = path.join(config.subtitleFontsDir, "msjh.ttc");
const fontBold = path.join(config.subtitleFontsDir, "msjhbd.ttc");
if (!existsSync(font)) {
  console.error(`搵唔到字型：${font}`);
  process.exit(1);
}

const titleSize = vertical ? 56 : 52;
const subSize = vertical ? 48 : 42;
const noteSize = vertical ? 28 : 24;
// 斷行寬度由影片實際像素同字級換算，唔靠 libass 自動斷（實測中文長句會爆框）。
const titleMaxWidth = wrapWidthFor(W, titleSize, 90);
const subWrapWidth = wrapWidthFor(W, subSize, 80);
const noteMaxWidth = wrapWidthFor(W, noteSize, 140);
const titleY = vertical ? 200 : 90;

/**
 * 平台安全區（直式 Shorts）。
 *
 * 為何要有：Shorts 喺手機播放時，**底部約 420px** 會被 YouTube 自己嘅 UI 蓋住
 * （影片標題片段、頻道名、訂閱提示；右側另外有讚好／留言／分享按鈕）。
 * 第三方實測指引一致：直式格式底部 30–35% 屬覆蓋區、重要文字應收喺中央 60% 之內，
 * 並明確講「唔好把字幕堆喺底部」、「字幕應置中或略高於中心」。
 *
 * 為何一定唔可以當佢係外觀問題：**AI 披露如果被平台 UI 遮住，就係標識義務嘅實質缺口**。
 * 之前版本披露放喺 y≈1770–1850（92–96% 高度）、字幕底邊喺 y=1620（84.4%），
 * 兩者都落喺覆蓋區之內。
 *
 * 改法：披露同字幕都由底部安全線往上排（字幕喺披露之上），保持原本視覺層次唔變。
 */
const safeBottom = vertical ? 420 : 80;
const subNoteGap = vertical ? 40 : 24;

let ok = 0;
let failed = 0;
for (const base of bases) {
  const mp3 = path.join(voiceDir, `${base}.mp3`);
  const srt = path.join(voiceDir, `${base}.srt`);
  const out = path.join(videoDir, `${base}.mp4`);
  if (!existsSync(mp3)) continue;
  const meta = readMeta(base);
  const dur = probe(mp3);

  /**
   * AI 背景（`--bg ai`）：由 gen-ai-bg.mjs 生成並拼好嘅背景片，長度係旁白長度 + 0.75 秒。
   * 搵唔到就退回 brand 並**印出警告同下一步指令** —— 靜靜地出一條冇 AI 視覺嘅片
   * 會令人以為 AI 層已經行過，係最差嘅失敗方式。
   */
  let aiBg = null;
  if (bgAi) {
    const f = path.join(config.outDir, "ai", base, `bg-${W}x${H}.mp4`);
    if (existsSync(f)) aiBg = f;
    else
      console.log(
        `   ⚠ ${base}：搵唔到 AI 背景 bg-${W}x${H}.mp4，本片改用 brand 背景。\n` +
          `      生成方法：node gen-ai-bg.mjs --base ${base}`,
      );
  }

  /**
   * 虛擬主播（`--bg presenter`）：由 gen-presenter-full.mjs 生成嘅**無聲版**口播片。
   *
   * 為何一定要用無聲版：音頻一律用返我哋自己嘅 edge-tts mp3。主播片自帶嗰段音頻
   * 係經 VAE **重合成**嘅（實測包絡相關 0.97 但波形只有 0.02）—— 時序一致所以口型對得上，
   * 但把嗰段當成正式音軌係錯嘅。用無聲版亦避免 ffmpeg 喺兩個輸入之間揀錯音頻流。
   *
   * 搵唔到就**大聲**退回 `ai`（有 AI 背景就用）或者 `brand`，唔會靜靜地出一條冇主播嘅片。
   */
  let presenterVid = null;
  if (bgPresenter) {
    const f = path.join(presenterDir, `full-${base}-silent.mp4`);
    if (existsSync(f)) presenterVid = f;
    else
      console.log(
        `   ⚠ ${base}：搵唔到主播片 full-${base}-silent.mp4，本片改用 ${
          existsSync(path.join(config.outDir, "ai", base, `bg-${W}x${H}.mp4`)) ? "ai" : "brand"
        } 背景。\n` +
          `      生成方法：node gen-presenter-full.mjs --base ${base}`,
      );
  }
  // 主播片搵唔到時嘅實際後備：有 AI 背景就用 AI，否則 brand（避免出一條空片）
  const aiBgEffective = aiBg ?? (bgPresenter && !presenterVid ? (existsSync(path.join(config.outDir, "ai", base, `bg-${W}x${H}.mp4`)) ? path.join(config.outDir, "ai", base, `bg-${W}x${H}.mp4`) : null) : null);

  // 標題與披露寫成檔案，交由 drawtext 讀（避免命令列轉義地獄）
  const titleTxt = path.join(tmpDir, `${base}-title.txt`);
  const noteTxt = path.join(tmpDir, `${base}-note.txt`);
  const titleLines = wrapBalanced(meta.title, titleMaxWidth);
  writeFileSync(titleTxt, titleLines.join("\n"), "utf8");
  /**
   * 畫面披露。**主播模式必須明確標示「AI 虛擬主播」。**
   *
   * 為何唔可以省：YouTube 政策把「AI 生成分身冒充人類專家」列為會失去營利資格嘅一類
   * （health／legal／finances／politics）。科技新聞雖然唔喺名單內，但擬真主播最容易
   * 令觀眾誤認為真人 —— 所以一定要喺畫面直接講清楚，唔可以只寫喺說明欄。
   * 詳見 `DIGITAL-HUMAN.md`。
   */
  const note = presenterVid
    ? `AI 虛擬主播（AI 生成人物）・合成語音　|　AI 生成腳本　|　資料來源：${meta.source || "見說明欄"}\n觀點為本頻道分析，不代表原媒體立場`
    : `AI 生成腳本・合成語音　|　資料來源：${meta.source || "見說明欄"}\n觀點為本頻道分析，不代表原媒體立場`;
  const noteLines = wrapCjk(note, noteMaxWidth);
  writeFileSync(noteTxt, noteLines.join("\n"), "utf8");

  // 披露由底部安全線往上排；字幕再排在披露之上，兩者都唔會落入平台 UI 覆蓋區。
  const noteH = blockHeight(noteLines.length, noteSize, 8);
  const noteY = H - safeBottom - noteH;
  const subMarginV = safeBottom + noteH + subNoteGap;

  // 自己輸出 ASS（PlayRes 對齊影片像素），唔用 force_style —— 見 lib/srt-to-ass.mjs 的說明。
  let assPath = null;
  if (existsSync(srt)) {
    assPath = path.join(tmpDir, `${base}.ass`);
    writeFileSync(
      assPath,
      srtToAss(readFileSync(srt, "utf8"), {
        width: W,
        height: H,
        fontName: config.subtitleFontName,
        fontSize: subSize,
        marginV: subMarginV,
        outline: 3,
        wrapWidth: subWrapWidth,
        // 底部中心，固定距離底部 subMarginV 像素；用 \pos 避免逐句跳位
        pos: { x: W / 2, y: H - subMarginV },
      }),
      "utf8",
    );
  }

  /**
   * `brand` 模式：**只有標題淡入**，披露句由第一格就全亮。
   *
   * 為何披露唔可以淡入：Shorts 喺 feed 係自動播放，**第一秒正好係碌緊嘅觀眾睇到嘅一刻**；
   * 為咗美觀而令 AI 披露遲一秒出現，就係用標識義務換裝飾 —— 唔值得。
   * （原本寫咗披露 t=1.0 才淡入，睇抽格時發現，已改。）
   *
   * 亦唔做逐行／位移：字幕係要邊聽邊讀嘅，大幅動態會拖低可讀性。
   */
  const titleAlpha = bgBrand || aiBgEffective || presenterVid ? `:alpha='min(1,t/0.45)'` : "";
  const chain = [
    `drawtext=fontfile='${fpath(fontBold)}':textfile='${fpath(titleTxt)}':fontcolor=white:fontsize=${titleSize}:line_spacing=16:x=(w-text_w)/2:y=${titleY}${titleAlpha}`,
    assPath ? `subtitles='${fpath(assPath)}':fontsdir='${fpath(config.subtitleFontsDir)}'` : null,
    `drawtext=fontfile='${fpath(font)}':textfile='${fpath(noteTxt)}':fontcolor=0x8F9FB0:fontsize=${noteSize}:line_spacing=8:x=(w-text_w)/2:y=${noteY}`,
  ].filter(Boolean).join(",");

  const loudFilter = loudnormFilter(mp3);
  // 唔可以靜默略過：filter 建立失敗曾經令我以為已經正規化（實際冇）。要出聲。
  if (!loudFilter) console.log(`   ⚠ ${base}：響度正規化未能建立 filter，本片未正規化`);

  // 影片來源必須綁死音頻長度。
  // 為何：color 來源本身無限長，只靠 -shortest 切唔準 —— 實測容器比音頻長 1.3~2.7 秒，
  // 尾部係「只有畫面冇聲」的凍結格。加 d= 之後凍結尾 0.000s（見 README 實測表）。
  const audioDur = probe(mp3);
  if (audioDur <= 0) console.log(`   ⚠ ${base}：量唔到音頻時長，本片未綁定長度`);
  const durArg = audioDur > 0 ? `:d=${audioDur.toFixed(3)}` : "";

  /**
   * 背景來源。`--bg plain`（預設）＝一直用嘅純色；`--bg motion`＝慢速抽象動態。
   *
   * 為何要慢：H.264 對「每格都大幅變化」嘅畫面要用高碼率。實測純色版視訊只 100 kbps
   * （60 秒 1.7 MB），所以動態一定要**慢到近乎察覺唔到**，否則檔案會暴漲幾倍，
   * 上載時間同 YouTube 重編都會受影響。呢個係刻意的取捨，唔係求其調慢。
   *
   * 色板延用現有品牌色（實測）：深藍 `0x14202E`、teal accent `0x3FB6A8`。
   * 全部係抽象漸變／網格／暗角 —— **唔生成任何寫實影像**，
   * 所以冇「捏造真實事件」嘅風險，亦唔需要額外披露（現有 AI 披露已覆蓋）。
   */
  // 實測發現：**成本主要嚟自「會動嘅漸變」**，唔係網格。
  // 平滑漸變每格都輕微變化 → 8-bit yuv420p 會出色帶，編碼器要花好多碼率。
  // 實測同一條稿：plain 101 kbps、static 436 kbps、soft 1,167 kbps、motion 1,267 kbps。
  // 所以 `brand` 用**靜態**品牌漸變做底，鬱嘅部分改用細面積元素（成本低好多）。
  const vsrc = bgMotion || bgSoft
    ? `gradients=s=${W}x${H}:r=30:c0=0x0E1A26:c1=0x14202E:c2=0x0C2B2E:c3=0x101C2A:n=4:speed=0.015${durArg}`
    : bgStatic || bgBrand
      ? `gradients=s=${W}x${H}:r=30:c0=0x0E1A26:c1=0x14202E:c2=0x0C2B2E:c3=0x101C2A:n=4:speed=0${durArg}`
      : `color=c=0x14202E:s=${W}x${H}:r=30${durArg}`;
  /**
   * `soft`／`static`／`motion`／`brand`／`ai` 嘅分別：
   *   static = 靜態漸變 + 暗角
   *   soft   = 慢速動態漸變 + 暗角
   *   motion = 慢速動態漸變 + 移動網格 + 暗角
   *   brand  = static + **品牌色條** + 標題／披露淡入（細面積動態，成本低）
   *   ai     = 本機生成嘅抽象片 + **文字遮罩** + 品牌色條（見下）
   * 分開做係因為編碼成本差好遠，要用實測數字決定值唔值。
   */
  /**
   * AI 背景嘅文字遮罩範圍：**由實際排版算出來**，唔硬編碼。
   * 標題區用標題實際行數同字級算；字幕＋披露區由底部安全線同字幕邊距反推。
   *
   * 為何要有遮罩（而唔係只靠背景夠暗）：AI 背景係流動、有高光嘅，任何一格都可能
   * 比周圍亮好多。字幕讀唔清只係難睇，但**披露句讀唔清就係標識義務嘅實質缺口**，
   * 唔可以靠「睇落應該夠暗」去賭 —— 所以用半透明遮罩把下限鎖死。
   */
  const titleScrimY = Math.max(0, titleY - 26);
  const titleScrimH = Math.min(H - titleScrimY, blockHeight(titleLines.length, titleSize, 16) + 52);
  const subScrimY = Math.max(0, H - subMarginV - Math.round(subSize * FONT_LINE_FACTOR * 2.2));
  const subScrimH = Math.min(H - subScrimY, H - safeBottom - subScrimY + 22);

  const bgChain = presenterVid
    ? [
        // 主播片係 832x1216，要填滿 1080x1920：等比放大到覆蓋，再中央裁切。
        // 一定要 `setsar=1`，否則源檔嘅 SAR 會令輸出尺寸唔對。
        `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=30`,
        // **只輕微壓暗**。主播係主體，唔可以好似 AI 抽象背景咁壓到灰暗；
        // 文字可讀性交由下面嘅遮罩負責，唔靠整體壓暗。
        `eq=brightness=-0.04:contrast=1.03:saturation=1.02`,
        `vignette=PI/5`,
        // 標題／字幕區遮罩：同 AI 背景一樣係**合規需要**（披露讀唔清＝標識義務缺口）
        ...gradientScrim(titleScrimY, titleScrimH, 0.45),
        ...gradientScrim(subScrimY, subScrimH, 0.55),
        // 品牌色條：同縮圖左邊嗰條一致（teal 0x3FB6A8）
        `drawbox=x=0:y=0:w=10:h=ih:color=0x3FB6A8@1.0:t=fill`,
      ].join(",")
    : aiBgEffective
      ? [
          // 壓暗 + 略提對比。AI 背景比靜態漸變光好多，唔壓暗就冇可能保證文字對比度。
          `eq=brightness=-0.14:contrast=1.06:saturation=1.05`,
          `vignette=PI/3.5`,
          // 標題區同字幕區各一段平滑漸變遮罩（見 gradientScrim 說明）
          ...gradientScrim(titleScrimY, titleScrimH, 0.4),
          ...gradientScrim(subScrimY, subScrimH, 0.5),
          // 品牌色條：同縮圖左邊嗰條一致（teal 0x3FB6A8），令影片同縮圖睇落係一套
          `drawbox=x=0:y=0:w=10:h=ih:color=0x3FB6A8@1.0:t=fill`,
        ].join(",")
      : bgMotion
        ? [
            `drawgrid=w=90:h=90:t=1:c=0x3FB6A8@0.06:x='mod(t*15,90)':y='mod(t*10,90)'`,
            `vignette=PI/4.5`,
          ].join(",")
        : bgSoft || bgStatic
          ? `vignette=PI/4.5`
          : bgBrand
            ? [
                `vignette=PI/4.5`,
                `drawbox=x=0:y=0:w=10:h=ih:color=0x3FB6A8@1.0:t=fill`,
              ].join(",")
            : null;

  const args = [
    "-hide_banner", "-loglevel", "error", "-y",
    // 主播片／AI 背景係現成視訊檔；其餘模式係 lavfi 即時生成。
    ...(presenterVid ? ["-i", presenterVid] : aiBgEffective ? ["-i", aiBgEffective] : ["-f", "lavfi", "-i", vsrc]),
    "-i", mp3,
    "-vf", bgChain ? `${bgChain},${chain}` : chain,
    ...(loudFilter ? ["-af", loudFilter] : []),
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
    /**
     * 音頻一定要指定 48 kHz。
     * 實測踩過：唔指定嘅話 aac 會跟 loudnorm 嘅內部取樣率輸出 **96 kHz**，
     * 而來源（edge-tts mp3）只係 24 kHz —— 即係做咗 4 倍無謂過取樣，
     * 音頻實際碼率 152 kbps、佔咗成個檔案 **58.9%**（實測 14 條平均）。
     * 96 kHz 雖然係 YouTube 官方接受嘅其中一個選項，但對 24 kHz 來源毫無增益。
     */
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
    "-shortest", "-movflags", "+faststart",
    out,
  ];
  const r = spawnSync(config.ffmpeg, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0 || !existsSync(out)) {
    failed += 1;
    console.log(`✖ ${base}`);
    console.log(`   ${(r.stderr || r.error || "ffmpeg 失敗").toString().split("\n").slice(-3).join(" ").slice(0, 260)}`);
    continue;
  }
  ok += 1;

  /**
   * 峰值守門：量**最終成品**嘅真峰值，超標就用純音頻 trim 重編。
   *
   * 為何一定要量成品而唔係量 filter 輸出：**AAC 編碼本身會令真峰值上升**
   * （實測 filter 輸出 -1.0 dBTP → 編碼後 -0.6 dBTP），所以編碼前守唔住編碼後。
   * 為何要迭代：重編本身又會再令峰值升少少，單次 trim 未必收斂（實測有一條差 0.1 dB）。
   * 重編時 `-c:v copy` 直接複製視訊，唔會再損視訊。
   */
  const fixPeaks = () => {
    let passes = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
      const trim = peakTrimDb(out);
      if (process.env.PEAK_DEBUG) console.log(`   [debug] attempt ${attempt}：trim=${trim.toFixed(2)} dB`);
      if (trim > -0.05) break;
      // 第一次行大步啲：每次重編都係一次有損 AAC 世代，收斂快啲就少一代。
      const step = attempt === 0 ? trim * 1.8 : trim;
      const tmpOut = path.join(tmpDir, `${base}-peakfix${attempt}.mp4`);
      const fx = spawnSync(
        config.ffmpeg,
        ["-hide_banner", "-loglevel", "error", "-y", "-i", out, "-c:v", "copy", "-af", `volume=${step.toFixed(2)}dB`,
          "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-movflags", "+faststart", tmpOut],
        { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
      );
      if (fx.status !== 0 || !existsSync(tmpOut)) {
        console.log(`   ⚠ ${base}：峰值修正第 ${attempt + 1} 次失敗（真峰值仍可能超標）`);
        break;
      }
      renameSync(tmpOut, out);
      passes += 1;
    }
    return passes;
  };
  let peakFixPasses = fixPeaks();

  /**
   * 響度救援：linear loudnorm 在輸入 TP 過低時會守不住 -14（實測 -15.8），
   * 峰值修正只會令響度更低。未達標就用 dynamic loudnorm 重做音頻，再守一次峰值。
   */
  const mid = measureLoudness(out);
  if (mid.integrated !== null && Math.abs(mid.integrated - LOUDNESS.I) > 1.5) {
    const dyn = loudnormDynamicFilter(out);
    const tmpOut = path.join(tmpDir, `${base}-loudrescue.mp4`);
    const rx = dyn && spawnSync(
      config.ffmpeg,
      ["-hide_banner", "-loglevel", "error", "-y", "-i", out, "-c:v", "copy", "-af", dyn,
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-movflags", "+faststart", tmpOut],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    if (rx && rx.status === 0 && existsSync(tmpOut)) {
      renameSync(tmpOut, out);
      peakFixPasses += fixPeaks();
      console.log(`   ↻ ${base}：linear 響度未達標（${mid.integrated} LUFS），已用 dynamic loudnorm 救援`);
    } else {
      console.log(`   ⚠ ${base}：響度救援失敗，維持 ${mid.integrated} LUFS`);
    }
  }


  // YouTube 自訂縮圖（1280x720）：標題 + 來源 + AI 生成標記
  const thumbPng = path.join(videoDir, `${base}.thumb.png`);
  const tTitleTxt = path.join(tmpDir, `${base}-thumb-title.txt`);
  const tSourceTxt = path.join(tmpDir, `${base}-thumb-source.txt`);
  const thumbTitleSize = 68;
  writeFileSync(tTitleTxt, wrapBalanced(meta.title, wrapWidthFor(1280, thumbTitleSize, 110)).join("\n"), "utf8");
  writeFileSync(tSourceTxt, `資料來源：${meta.source || "見說明欄"}　·　AI 生成內容`, "utf8");
  const thumbArgs = [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x0F1A26:s=1280x720",
    "-vf", [
      // 左側強調色條
      "drawbox=x=0:y=0:w=14:h=720:color=0x3FB6A8@1.0:t=fill",
      `drawtext=fontfile='${fpath(fontBold)}':textfile='${fpath(tTitleTxt)}':fontcolor=white:fontsize=${thumbTitleSize}:line_spacing=22:x=(w-text_w)/2:y=(h-text_h)/2-20`,
      `drawtext=fontfile='${fpath(font)}':textfile='${fpath(tSourceTxt)}':fontcolor=0x8F9FB0:fontsize=30:x=(w-text_w)/2:y=h-110`,
    ].join(","),
    "-frames:v", "1", thumbPng,
  ];
  const tr = spawnSync(config.ffmpeg, thumbArgs, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const hasThumb = tr.status === 0 && existsSync(thumbPng);

  // 說明欄（Stage 4 上載用）
  // 多來源時必須逐條列出連結 —— 唔可以只寫「見說明欄」，因為呢度就係說明欄本身（實測踩過）。
  const sourceBlock =
    (meta.pairs?.length ?? 0) > 1
      ? ["資料來源：", ...meta.pairs.map((p, i) => `${i + 1}. ${p.source || "（未標明）"} — ${p.url || "（冇連結）"}`)]
      : [meta.source ? `資料來源：${meta.source}` : "", meta.original ? `原文連結：${meta.original}` : ""];
  /**
   * 說明欄披露。主播模式要講明「AI 虛擬主播、非真人」——
   * 除咗合規，亦係避免觀眾誤認。畫面嗰句（note）已經有，呢度係第二重。
   *
   * 注意：YouTube 說明欄**唔會**渲染 Markdown，所以唔可以用 `**粗體**` 之類嘅語法，
   * 只可以用純文字或者【】。
   */
  const disclosure = presenterVid
    ? "本片由【AI 虛擬主播】播報 —— 該主播為 AI 生成人物，並非真人，聲音為合成語音。腳本由 AI 生成，事實陳述引自上述來源，觀點與解讀部分為本頻道分析，不代表原媒體立場。"
    : "本片腳本由 AI 生成，旁白為合成語音（AI 合成）。事實陳述引自上述來源，觀點與解讀部分為本頻道分析，不代表原媒體立場。";
  const desc = [
    meta.title,
    "",
    ...sourceBlock,
    "",
    disclosure,
    "",
    // 標籤內唔可以有空白：YouTube／TikTok 嘅 hashtag 遇到空格會斷開變無效。
    meta.tags ? `#${meta.tags.split(/[,，]/).map((t) => t.trim().replace(/\s+/g, "")).filter(Boolean).join(" #")}` : "",
  ].filter((l) => l !== null && l !== undefined).join("\n").replace(/\n{3,}/g, "\n\n");
  writeFileSync(path.join(videoDir, `${base}.description.txt`), desc.trim() + "\n", "utf8");

  const vDur = probe(out);
  const kb = Math.round(readFileSync(out).length / 1024);
  // 驗證影片真嘅同聲音一齊完（唔信 -shortest，要量 stream）。
  // 呢個缺陷出過 14/14 全中：容器比音頻長 2.7 秒，尾段只有畫面冇聲。
  const aStream = probeStream(out, "a");
  const vStream = probeStream(out, "v");
  const freezeTail = vStream - aStream;
  const tailNote =
    aStream <= 0 || vStream <= 0
      ? "stream 時長未量到"
      : `${freezeTail <= 0.15 ? "✅" : "⚠"} 影片 ${vStream.toFixed(2)}s / 聲音 ${aStream.toFixed(2)}s` +
        (freezeTail > 0.15 ? `（尾部凍結 ${freezeTail.toFixed(2)}s）` : "");
  // 驗證響度真的落到目標（唔信 filter，要量）
  const before = measureLoudness(mp3);
  const after = measureLoudness(out);
  const lufsOk = after.integrated !== null && Math.abs(after.integrated - LOUDNESS.I) <= 1.5;
  // 峰值門檻收緊到 +0.2：filter 鏈尾已加 alimiter，保證 TP ≤ -1.5，所以唔應該再超。
  const peakOk = after.truePeak !== null && after.truePeak <= LOUDNESS.TP + 0.2;
  const loudNote =
    after.integrated === null
      ? "響度未量到"
      : `${before.integrated ?? "?"} → ${after.integrated} LUFS（目標 ${LOUDNESS.I}）${lufsOk ? "✅" : "⚠"}　TP ${after.truePeak} dBFS${peakOk ? "✅" : "⚠"}`;
  // 驗證音頻參數真嘅落咗去：唔指定嘅話 aac 會跟 loudnorm 輸出 96 kHz（4 倍過取樣）。
  const rate = probeAudioSampleRate(out);
  const rateOk = rate === 48000;
  console.log(`✅ ${base}`);
  console.log(`   ${W}x${H}　${vDur.toFixed(1)} 秒　${kb} KB　→ out/video/${base}.mp4${hasThumb ? "　+ 縮圖" : ""}`);
  console.log(`   長度：${tailNote}`);
  console.log(`   音頻：${rate ? `${rate / 1000} kHz` : "未量到"}${rateOk ? " ✅" : " ⚠ 應為 48 kHz"}${peakFixPasses ? `　（峰值修正 ${peakFixPasses} 次）` : ""}`);
  console.log(`   響度：${loudNote}`);
}

console.log(`\n完成 ${ok} 條${failed ? `、失敗 ${failed} 條` : ""} → ${videoDir}`);
