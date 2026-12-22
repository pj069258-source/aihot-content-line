# 交接：AI 快訊 內容生產線

> 一份文件講清：呢套嘢係咩、你要做咩、點運作、有咩已驗證、有咩未做。
> 最後更新：2026-10-07

---

## 一、一句話

自架一套 AI 行業內容生產線：上游由 **AIHOT 引擎**（MIT 授權，自己嘅品牌同信源）自動採集、精選、寫作、聚簇；
下游接上**口播稿 → 粵語配音＋字幕 → 影片 → 圖文卡片 → 發佈封包**，最後由你人眼確認後上載 YouTube。

---

## 二、你要做嘅事（只有三步）

```powershell
# 1. 覆核（唯一只有你可以做嘅一步）
start "" "C:\Users\Jason\content-line\out\review.html"

# 2. 上載：跟封包內嘅說明做，每條約 1 分鐘
notepad "C:\Users\Jason\content-line\out\publish\CHECKLIST.md"

# 3. 每日出稿（一條命令；亦可以登記做排程工作）
powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Users\Jason\content-line\daily-run.ps1"
```

**`daily-run.ps1` 係每日流程嘅一條命令**：確保引擎在跑 → 報告日報出咗未 →
增量跑生產線（唔會重做任何已完成嘅稿）→ 印出跟住要做咩 → 寫入 `logs\daily-run.log`。
`-Status` 可以唯讀檢查（唔跑生產線）。**呢個亦係「每日自動出稿」缺咗嘅一環** ——
引擎會自己出日報，但生產線唔會自己跑；想真正自動，就把上面一行登記做 Windows 排程工作
（建議每日 09:00，即日報 08:00 出刊之後；我未幫你登記）。

**揀聲**：覆核頁底部有三個聲音樣本可以即場播。佢哋已經**統一到出片同一響度**（-14 LUFS），
所以係公平比較；詳細數字（語速、達標需要幾多字）睇 `out\voice-samples\對照表.md`。
**實測重點**：HiuGaai 得 218 字/分，比 WanLung 嘅 285 慢 23% —— 如果揀佢，
要同時改 `config.mjs` 嘅 `tts.charsPerMinute`（現時 291，係量 WanLung 得出），否則所有稿都會超時約 25%。
重新產生樣本：`node make-voice-samples.mjs`

`review.html` 一頁睇齊：可即場播放嘅影片、縮圖、卡片、口播稿全文、來源連結、人手確認清單（剔選狀態自動保存）。
**每條目都已經內嵌 `title.txt`／`description.txt`／`tags.txt` 嘅原文** ——
撳一下個框就全選，Ctrl+C 即貼上 YouTube Studio，唔需要再逐個開檔（亦避免順手貼錯條）。
同樣內容嘅 markdown 版係 `out\REVIEW.md`，每條都列咗**原文連結**同**口播稿路徑** ——
要核對「標題同口播有冇同原文矛盾」就由嗰條連結入去（匯總稿會列齊全部幾條來源）。
封包在 `out\publish\<檔名>\`，內有 `video.mp4`、`thumbnail.png`、`title.txt`、`description.txt`、`tags.txt`、`publish.json`。

---

## 三、上游：AIHOT 引擎（`C:\Users\Jason\aihot`）

- 18 個 AI 行業信源（官方部落格＋媒體），持續採集
- 引擎負責：採集 → 精選 → 寫作 → 事件聚簇 → 熱點榜 → 日報／週報／月報 → 主題／搜索 → Agent（MCP）→ 後台
- 品牌：**AI 快訊**（MCP 工具前綴 `aikuaixun`、爬取 User-Agent `AIKuaixunBot/1.0`）
- 後台：<http://127.0.0.1:3000/admin>（密碼在 `aihot\.env` 的 `ADMIN_PASSWORD`）
- 網站：<http://127.0.0.1:3000>

**啟動／停止**（重開機後要手動拉起）：

```powershell
$pg='C:\Users\Jason\pgsql17\pgsql\bin'
Start-Process "$pg\postgres.exe" -ArgumentList '-D','C:\Users\Jason\aihot-pgdata' -WindowStyle Hidden
cd C:\Users\Jason\aihot
Start-Process cmd.exe -ArgumentList '/c npm.cmd run dev:api    > logs\api.log 2>&1' -WindowStyle Hidden
Start-Process cmd.exe -ArgumentList '/c npm.cmd run dev:worker > logs\worker.log 2>&1' -WindowStyle Hidden
Start-Process cmd.exe -ArgumentList '/c npm.cmd run dev:web    > logs\web.log 2>&1' -WindowStyle Hidden
```

一句確認引擎健全：

```powershell
node "C:\Users\Jason\content-line\check-upstream.mjs"
```

---

## 四、下游：生產線（`C:\Users\Jason\content-line`）

`node make.mjs --limit N [--new-only]` 一次跑齊：

| 步 | 做咩 | 產出 |
|---|---|---|
| ① | 精選事件 → 口播稿（**含自動接地審查**） | `out\<日期>-<id>.md` / `.txt` |
| ①B | **匯總稿**：優先讀上游真實日報，未出刊時退回窗口內精選 | `out\<日報日期>-roundup.md` / `.txt` |
| ② | 粵語配音 + 逐句字幕（edge-tts） | `out\voice\<同名>.mp3` / `.srt` |
| ③ | 影片 + 縮圖 + 說明欄（**含響度正規化**） | `out\video\<同名>.mp4` / `.thumb.png` / `.description.txt` |
| ④ | 圖文卡片（4:5） | `out\card\<同名>-1080x1350.png` |
| ⑤ | 發佈封包 | `out\publish\<同名>\` |
| ⑥ | **發佈前檢查**（平台限制＋合規） | 報告 |
| ⑦ | **影片字幕 QA**（逐條機械驗證＋Shorts 安全區） | 報告 |
| ⑧ | 離線覆核頁 | `out\review.html` |

**①B 會把匯總稿併入 ②–⑤ 嘅清單**，所以一條命令就出齊「單條深度 ＋ 當日匯總」兩種片，
唔需要另外手動叫。已增量保護：同一期匯總稿已打包就唔會重生成。

另有 `out\REVIEW.md`（覆核台）同 `out\usage.json`（LLM 用量記帳）。

**兩種內容格式**：

- `stage1-script.mjs` —— **單條深度**：一件事一條片，60 秒
- `stage1b-roundup.mjs` —— **匯總廣度**：多條精選合成「今日／本週 AI 快訊」，90 秒，優先讀上游真實日報

**常用參數**：

```powershell
node make.mjs --limit 5                    # 做 5 條
node make.mjs --limit 10 --new-only        # 只做未完成嘅（每日用）
node make.mjs --skip script,voice          # 跳過某些階段
node stage1-script.mjs --item <articleId>  # 單獨重生成某一條
node stage1-script.mjs --dry-run           # 只印材料，唔花 token
node stage2-voice.mjs --check              # 只列「今次會配邊幾條」，唔做嘢
node check-video.mjs                       # 只跑字幕 QA
node review-page.mjs --open                # 只重建覆核頁並打開
node stage5-card.mjs --size 1080x1080      # 1:1 卡片
node stage3-video.mjs --size 1920x1080     # 橫式長片
```

---

## 五、已驗證嘅事（全部有實測數字，唔係聲稱）

> **一條命令重跑全部驗證**：`node verify-all.mjs`（**唯讀**，唔會改動任何稿件／影片／卡片／封包），
> 會跑齊下面所有檢查，另外補做三項逐條量度（音頻參數全掃、字幕時間軸對齊、引擎備份新鮮度），
> 並寫出報告 `out\VERIFICATION.md`。最新一次：**12 項全部通過**。

| 項目 | 結果 |
|---|---|
| 上游能力自檢 | **11 項：8 正常、3 待出刊、0 故障** |
| MCP（給 Agent 用） | 7 個工具，**實際呼叫成功** |
| 後台 | 登入成功並取得 CSRF |
| 接地審查（防幻覺） | 每個數字同拉丁專名都比對原材料；現有稿 **0 條硬錯誤** |
| 標題排版 | **已修孤行**：原本 14 條標題有 **12 條**尾行過短（幾條只得 3 個字，例如「嘅信任」）。已加平衡斷行（唔增加行數、揀最平均嘅斷法），套用到影片／縮圖／卡片標題。實測 5 條嚴重孤行完全修好，其餘全部改善 |
| 視訊參數 | **已核對**：H.264 **High profile**、level 4.0、yuv420p、30 fps、1080×1920 —— 全部係 YouTube 建議值。1:1 原大抽格目視：文字邊緣銳利、無壓縮鬼影 |
| 影片視覺（第 1 層：畫面） | **已升級**：純深藍底 → **靜態品牌漸變 + 暗角 + 品牌色條**（同縮圖一套）+ 標題淡入。一律**抽象**，唔生成任何寫實影像（零假資訊風險）。實測守住：字幕帶位置同白像素比例**同舊版完全一致**（即冇損害可讀性）、Shorts 安全區 ✅、15/15 長度同步／48 kHz／響度／真峰值達標。成本：視訊碼率 101 → 465 kbps（15 條 24.8 → 60.9 MB，重渲染 4.5 分鐘）。**AI 披露唔做淡入**（Shorts 自動播放，第一秒就要見到）。**還原：`--bg plain`**；**新舊對照：`out\ab-samples\`** |
| AI 視覺層（`--bg ai`） | **已完成並全套驗證**：本機（RTX 4090）用 MiniMax H3 生成抽象視覺，**按旁白逐句切換**。三個新程式 `stage2b-visual-plan.mjs`（分鏡）→ `gen-ai-bg.mjs`（生成＋拼接）→ `stage3-video.mjs --bg ai`；一鍵 `make.mjs --ai`（預設唔開，一份稿約 30 分鐘 GPU）。**唔用官方產品圖 —— 查證結果係 NVIDIA 明文禁止（連編輯用途影像都禁止），詳見 `VISUAL-LAYER.md`**。實測：13 條片段共 **30 分鐘**（每條 2.5 分鐘）、成片 30.4 MB／4,228 kbps（brand 版 3.9 MB／465 kbps）。守住：**綠色主調 0.01%**（色相 70–160° 量度）、字幕帶背景亮度 YLOW 3–13/255 → **白字對比度 10.4:1～17:1**（要求 3:1）、字幕帶 y=1211..1386 安全區 ✅、48 kHz／-15.1 LUFS／TP -1.1 ✅。拼接邏輯自測 14/14（含「片段不足」分支）。`verify-all.mjs` 現時 **14/14 全部通過** |
| 影片響度 | **-14.5 ～ -14.7 LUFS**（YouTube 目標 -14）、TP -1.1 ～ -1.3 dBFS |
| 音頻編碼參數 | **已修**：原本輸出 **96 kHz**（來源只係 24 kHz，即 4 倍無謂過取樣），音頻實際碼率 152 kbps、佔檔案 **58.9%**。已改為 **48 kHz / 128 kbps**（跟 YouTube 建議）：音頻佔比降到 53.1%、14 條總大小由 26.1 MB 降至 **23.4 MB**。`stage3-video.mjs` 已加關卡量度實際取樣率 |
| 真峰值（true peak） | **已修**：`loudnorm` linear 只保證響度、唔保證真峰值，實測有一條出到 **-0.7 dBTP**（YouTube 上限 -1.0）。試過 `alimiter`（無效，佢管嘅係樣本峰值）同純靜態增益（響度去唔到）之後，改用**量最終成品 + 純音頻 trim 重編**。現時 **15/15 響度達標（-14.8～-15.3 LUFS）、15/15 真峰值達標（-1.4～-1.0 dBTP）**，最多只需 1–2 次修正 |
| 影片長度一致 | **逐條量 stream**：影片與聲音同時結束（凍結尾 0.00s）。修正前 **14/14 全部**尾巴多 2.7 秒「只有畫面冇聲」，已修好（見 `README.md` 實測表） |
| 日報 → 匯總稿 | **已端到端實測**：`make.mjs` 已加入 ①B 匯總稿階段，會把匯總稿併入 ②–⑤ 清單。實測（用備份／還原方式跑真嘅正向路徑）：生成匯總稿 → 配音 → 影片（長度同步）→ 卡片 → 封包 → ⑥14/14 → ⑦14/14，exit 0。修好前會喺配音之後崩潰，令影片／卡片／封包全部唔會做 |
| 每日出稿自動化 | **已補上缺失嘅一環**：引擎會自己出日報，但生產線唔會自己跑 —— 之前要靠人記得每日叫 `make.mjs`。現有 `daily-run.ps1`（確保引擎在跑 → 報告日報狀態 → 增量跑生產線 → 寫日誌 `logs\daily-run.log`）。**已實測**：`-Status` 唯讀模式正常；實跑 exit=0、15 個封包、正確跳過已完成嘅稿、日誌完整。**另外會報匯總稿用咗邊個來源**（真日報／精選），若日報已出刊但匯總稿竟然退返用精選，會出 `WARN` 並叫你查邊度 —— 因為「真日報 → 匯總稿」係唯一喺第一份日報出現之前測唔到嘅整合 |
| 中文字形／命名 | **已檢查**：`node check-zh.mjs` —— 發佈用文字（title／description／tags／卡片）**簡體殘留 0、大陸式異體 0、中文公司譯名 0**。修正過：「托管」→「託管」（連口播稿一併改）；**公司名唔一致** —— 15 條之中有 2 條用「英偉達」「微軟」而其餘用 NVIDIA／Microsoft，已加確定性正規化（模型唔一定跟規則），三個表面（影片／說明欄／卡片）一律用英文原名。同時確認一個陷阱：**OpenCC `s2hk` 會把「戶」轉成「户」、「群」轉成「羣」**（方向倒轉），所以唔可以把已係繁體嘅文字再過一次 OpenCC |
| 日報映射（欄位） | **已單元測試 21 項**：`node test-daily.mjs`。用引擎原始碼嘅真實回傳形狀，確認 lead 排第一、同名條目合併**唔會蓋走來源／原文連結**、分節次序保持、快訊排最後且確實冇摘要；另覆蓋匯總稿命名（唔可以喺 00:00–08:00 之間佔用當日檔名）。引擎更新之後可即刻重測 |
| 聲音樣本公平性 | **已修**：原本三個樣本係未正規化嘅原始 TTS（-19.3 ～ -21.5 LUFS，相差 2.2 dB），而實際出片係 -14 LUFS —— 即係你會因為大細聲而覺得某把聲「好啲」，而且聽到嘅唔係成品音量。現已用**同一段文字 + 同出片一樣嘅響度標準**重做：-14.4 ～ -14.9 LUFS、TP 全部達標。並量出各把聲嘅語速（WanLung 285、HiuMaan 280、HiuGaai 218 字/分） |
| 覆核頁完整性 | **已檢查**：`node check-review.mjs` —— 頁面本機資源**全部有效、0 斷鏈**，14 條稿每條都齊（口播稿／口播文字／影片／縮圖／卡片／封包） |
| 引擎備份 | **原本完全冇**（引擎把「未配置物件儲存」當正常，唔會出警報）。現已提供本機備份並**實測還原**：`pg_dump` 2.39 MB → 還原到臨時資料庫 → 8 個表逐個核對完全一致（articles 172、publications 171、facts 68、stories 66…）→ 刪走臨時庫。修剪邏輯亦實測（Keep 2 跑 4 次 → 最後正好剩 2 個） |
| 交付檔案合規掃描 | **已掃描 56 個交付檔案**：AIHOT 字樣 **0**、`aihot.news` **0**、內部路徑 **0**、本機 URL（`127.0.0.1`／`localhost`）**0**、未填佔位符 **0**、簡體字殘留 **0** |
| 音頻完整性 | **逐條掃描內部靜音**（-40dB、>1.2 秒）：14/14 冇異常缺口。唯一一條有 1.35 秒停頓，經核對係**段落之間嘅自然停頓**（edge-tts 嘅 cue 首尾相接，停頓跨越 cue 邊界），唔係 TTS 掉字 |
| 平台安全區（Shorts） | **已修**：原本字幕（84.4% 高度）同 AI 披露（92–96%）都落入 Shorts 底部 UI 覆蓋區 —— 披露被遮即標識義務有缺口。已整組上移，實測最低文字底邊 **77.0%**、底部 441px 全空。`check-video.mjs` 加咗關卡防止復發 |
| 字幕 QA | **14 條片、逐條驗證全部通過**，陰性對照全部 0.000% |
| 日報合成 | **已提前合成驗證**：窗口正確（10-07 08:00 → 10-08 08:00）、有 lead 同分節、規則式編排（唔花 token）；驗證後已清走，明早 08:00 正常出刊 |
| 日報 → 匯總稿 | **已靜態驗證**（追到上游原始碼）：`/api/v1/dailies/latest` 實際回傳 `report.sections[].items[]` 帶 `title`／`summary`／`source.name`／`links.{aihot,original}`，`flashes` 冇 summary 但排序永遠在 sections 之後 —— 同我哋 `dailyItems()` 完全對得上，所以匯總稿一定攞到有摘要嘅材料，唔會靜默降級 |
| 週報／月報 | ✅ **已驗證**（用有資料嘅期間合成；見「五之一」）。自然排程：W41 於 10-12、月報於 11-01 |
| 字幕排版 | 已修中文排版：避頭點、避免孤字、**用 `\pos` 固定位置**（libass 自動排位會令字幕逐句跳位） |
| 發佈封包含 API 欄位 | `containsSyntheticMedia: true`（已由官方規格確認欄位名） |
| 增量模式（每日自動出稿用） | **已實測**：無新內容時正確報「本次冇新內容」並跳過②③④⑤，**唔會重做舊稿**（修好前會重做一條）；模型歸併判定為重複嘅稿會被擋住，唔會出重複內容 |

---

## 五之一、週報／月報：已驗證（附方法）

**先講陷阱**：排程用嘅 `dueWeekly`／`dueMonthly` 係取「最後一個**完整**期間」——
2026-10-07 跑就會得到 W40 同 2026-09，而該期間永遠唔會有日報（因為我哋所有文章嘅判斷都發生在 10-07 晚上）：

```
dueWeekly : 2026-W40     ✖ no daily entries in the period
dueMonthly: 2026-09      ✖ no daily entries in the period
```

呢個**唔係 bug**：`judgedReports` 要求窗口內有已評分嘅 `publications`，
而任何 10-08 之前嘅日報窗口都喺我哋開始收料之前。所以 W40 同 2026-09 **本來就應該冇日報**。

**解法**：`composeWeekly(label)`／`composeMonthly(label)` 收 label 參數，
所以可以直接合成**實際有資料嘅期間**（包含 10-08 嘅 W41 同 2026-10），唔需要等 10-12。

**實測結果（三種全部成功）**：

| 報告 | 期間 | 結果 |
|---|---|---|
| 日報 `2026-10-08` | 10-07 08:00 → 10-08 08:00 | ✅ lead＋分節，`model=null`（規則式，唔花 token），`judgedReports=14` |
| 週報 `2026-W41` | 10-04 → 10-11 | ✅ **總述 120 字**（模型撰寫）、themes(1)、`metrics={totalStories:1, selectedCount:1, reportsCovered:1}` |
| 月報 `2026-10` | 09-30 → 10-31 | ✅ **總述 99 字**（模型撰寫）、themes(1)、同上 metrics |

- 週報／月報嘅 `themes[0]` 結構：`{ heading: "行业动态", summary: null, storyRefs: [{role, score, title, factId, itemId, summary, source…}] }`
- `themes[0].summary` 為 `null` 係**正確**：分節要載 ≥3 件事才寫導讀（`INTRO_EVENTS = 3`），而當時只有 1 件
- 總述由模型撰寫，但經 `grounded()`（必須在條目語料中找到出處）同 `fitted()`（字數上限）把關

**驗證方式**：合成 → 檢查結構 → **全部刪除**。
刪除係必要嘅 —— 排程器只做「未存在」嘅 key（`if (have.has(key)) continue`），
留低測試報告會令到自然排程以為已出刊而**永久跳過**，凍結一份缺咗大部分內容嘅報告。
刪除後已確認 `reports`／`report_revisions` 皆為 0、API 回復 404。

**自然排程維持不變**：W40 同 2026-09 依然唔會有報告（本來就冇料），
W41 會喺 **2026-10-12（週一）10:00** 由排程器正常合成，月報喺 **11-01**。

---

## 六、合規要點（你要求「合法合規」，呢幾點必須知）

1. **AI 生成內容披露** —— 三重做齊：
   - 影片畫面底部：常駐「AI 生成腳本・合成語音｜資料來源：X」
   - 說明欄：明寫「本片腳本由 AI 生成，旁白為合成語音（AI 合成）」
   - **上載時你仍要在 YouTube Studio 嘅「Altered content」揀『是』**（呢個只有你能做）
   - 封包 `publish.json` 已備好 API 欄位 `containsSyntheticMedia: true`。
     **注意**：要等 YouTube API 審核通過，用 API 上載先有意義（否則影片會鎖死私人）；
     手動上載時，你仍要在 Studio 自己聲明 —— 見第七節。
2. **品牌** —— AIHOT 嘅名同 logo 不在 MIT 授權內，已全部換成「AI 快訊」
3. **來源** —— 只讀本機自架實例，**冇取用 aihot.news 嘅資料**；信源係引擎自己嘅名單
4. **版權** —— 畫面全部自己生成（純文字卡＋燒入字幕），**冇用任何第三方圖片或影片**；
   事實引自來源並逐條列出原文連結
5. **唔可以照讀摘要** —— YouTube 對「大量生產、重複性內容」有政策，所以口播稿要求加一層
   自己的解讀，且解讀必須同事實分開表述
6. **AI 虛擬主播（額外一重）** —— 用數字人出鏡時，除咗上面三重披露，仲要：
   - 畫面常駐 **「AI 虛擬主播」** 字樣（同「AI 生成人物」並列）
   - 主播**唔可以有真人身份**：唔改名、唔設背景、唔自稱專業人士
   - 主播只陳述我哋自己嘅稿，**唔可以提供投資／健康／法律建議**
     （YouTube 政策第 3 類明文禁止 AI 角色就敏感題材提供意見）
   - 主播肖像係 AI 生成，**唔可以似任何真實人物**
   詳細授權審查同風險處理見 `DIGITAL-HUMAN.md`。

---

## 七、未做 / 待你決定

| 事項 | 狀態 |
|---|---|
| **你自己睇一次成品** | ⏳ **唯一未驗證嘅一環** —— 內容質素只有你可以判斷 |
| AI 虛擬主播層 | ✅ **已跑通**：61.2 秒女主播口播片、15/15 驗證通過（見 `DIGITAL-HUMAN.md`） |
| ↳ 主播片要唔要變成預設 | ❓ 未決定。政策第 1 類風險（模板化量產）會**因為加數字人而加深**，建議只重點稿用 |
| ↳ 舊 15 條片要唔要重生成（女聲＋主播） | ❓ 每條約 47 分鐘 GPU，15 條約 12 小時，等你決定 |
| 第 4B 環：API 上載 | ⛔ **已查證：技術上可行但未審核前完全無用**（見下） |
| ↳ 若要自動化：申請 **YouTube API 審核** | ❓ 唯一出路，需你決定是否申請 |
| 第 6 環：其他平台（小紅書／抖音等） | ⏸ 你話 YouTube 穩定後再做 |
| 品牌標記畫在影片／縮圖／卡片上 | ❓ 未做，等你話要唔要 |
| 每朝自動出稿（工作排程器） | ❓ 已提供指令，但**未代你註冊**（系統改動應由你決定） |

### 為何 API 上載現階段無用（官方原文）

YouTube 官方說明頁 [Videos locked as private](https://support.google.com/youtube/answer/7300965) 原文：

> When a video is locked as private, it won't appear on your channel or in search results…
> **Unlike user-selected private videos, you will not be able to change the video's state** until
> after you have successfully submitted the video for re-review.
>
> For videos that have been locked as private due to upload via an unverified API service,
> **you will not be able to appeal**. You'll need to **re-upload** the video via a verified API
> service or via the YouTube app/site. **The unverified API service can also apply for an API audit.**

再由 API 文檔印證（[Videos](https://developers.google.com/youtube/v3/docs/videos)）：

> All videos uploaded using the `videos.insert` endpoint from **unverified API projects created
> after 28 July 2020** will be **restricted to private viewing mode**. To lift this restriction,
> each API project must **undergo an audit**.

**三點結論**：

1. 未審核嘅專案，用 API 上載嘅片會**鎖死私人** —— **連 YouTube Studio 都改唔到**（同自己揀「私人」唔同）
2. 呢種情況**冇得上訴**，只能**重新上載**（用網站／App，或者已審核嘅 API 服務）
3. 所以現階段手動上載唔係「將就」，而係**唯一可行**嘅路。每條約 1 分鐘

**要真正「一鍵上載」**：為 Google Cloud 專案申請 [YouTube API 審核](https://support.google.com/youtube/contact/yt_api_form)。
通過之後，`stage4-package.mjs` 已備好嘅 `publish.json`（`privacyStatus`、`containsSyntheticMedia: true`、
`categoryId`、`defaultLanguage`）就可以直接餵入 `videos.insert`，屆時我可以補上上載程式。
審核需時，同埋要你嘅專案資料 —— 所以呢步由你決定幾時做。

**📄 完整資料睇 `API-AUDIT.md`**（已備好）：
- **配額唔係問題** —— 官方預設已經有 **100 次 `videos.insert`／日**（我哋一日 15 條，遠低於）
- 逐項核對我哋對 Developer Policies 嘅合規狀況（**生產線本身完全合規**）
- **仲欠三樣**才夠資格申請：私隱政策、撤銷授權機制、資料刪除機制（三樣都係 API client 層面，同手動上載無關）
- **一份可以直接用嘅用途描述草稿**（英文，申請表用）


---

## 八、成本

累計 **26 次 LLM 呼叫、輸入 28,863 token、輸出 6,667 token**（6 次跑，共 14 條片）。
用 `deepseek-flash` off-peak 價計（輸入 $0.15／輸出 $0.6 每百萬 token），**總成本唔夠一美分**。

edge-tts（配音）、ffmpeg（合成）、OpenCC（繁簡）全部免費、本機執行。

---

## 九、已知限制

- **引擎唔會自己啟動。** 冇任何 Windows 排程工作 —— 一 reboot 就要人手起返，
  而日報係由 worker 每半小時檢查一次，worker 唔在生就唔會出刊。
  已備好一鍵啟動腳本 `start-engine.ps1`（**冪等**：全部在跑就全部報 SKIP，唔會起重複）：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\Jason\content-line\start-engine.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\Jason\content-line\start-engine.ps1 -Status
  ```
  想開機自動起，將上面第一行登記做登入排程工作即可（我未幫你登記 —— 呢個係會長期留低嘅系統改動，想你先確認）。
- **唔會睡眠**：實測插電後睡眠逾時 = 0（永不），所以 08:00 唔會因為休眠而走數。
  就算真嘅斷電重開，worker 一返嚟就會補做（`composeDueReports` 會由缺嘅期號補起），只係唔準時。
- **引擎原本冇任何備份。** 引擎自帶嘅備份要物件儲存憑證（`DB_BACKUP_STORE_*`），
  而實測你嘅 `.env` 內全部係註釋、`.data\backups` 唔存在、`ops.backup` 從未跑過、
  `backup.last` 冇記錄 —— 而引擎把「未配置」當正常，所以**唔會出警報**。
  引擎入面日報／週報／月報係編輯產出、唔可以重跑就有，所以已備好一個唔需要雲端嘅本機備份：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\Jason\content-line\backup-engine.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\Jason\content-line\backup-engine.ps1 -Status
  ```
  每次會 `pg_dump` 到 `C:\Users\Jason\aihot-backups\`、**驗證壓縮檔可讀**（讀 TOC，唔合格就刪掉唔留低假備份）、
  再按 `-Keep`（預設 14）修剪。**建議每日一次**；想開機自動跑就登記做排程工作（我未幫你登記）。
- **`start-engine.ps1` 已實測「服務停咗 → 起返」**：用 web（3000，對出刊非關鍵）實測 ——
  殺咗佢嘅程序樹、確認埠完全釋放，再跑腳本：正確報 `START web`、其餘三個報 SKIP、
  health 四個全部 OK、exit 0、之後只有一個 web 程序（冇起重複），api 全程未受影響。
  **未逐個實測嘅**：api／worker／postgres 各自嘅起返路徑（機制相同，但未逐一試過）。
- **口播稿係粵語口語**（嘅／係／唔／嚟）。要改書面繁體或簡體，改 `config.mjs` 的語言設定再重跑第 1 環。
- **影片畫面係純文字卡**（深色背景＋標題＋字幕＋披露），冇動畫、冇配圖。可觀但樸素；
  要加品牌標記或視覺元素，講一聲我改模板。
  （字幕同披露已按 Shorts 安全區上移，中段留白比以前多；如想字幕再上移到畫面正中，亦講一聲。）
- **字幕位置靠 `\pos` 硬定**，唔跟隨不同片長自動調整；換畫幅（例如橫式）會自動重算。
- **引擎介面本身仍係簡體中文**（框架自帶，826 行／82 檔），內容係繁體。全面繁體化係另一個工程。
- **AIHOT 嘅聚簇有漏**（實測同一件事一邊有 fact、一邊冇），所以第 1 環有第二層模型歸併把關。
- **日報窗口若完全冇判斷過內容就會當上游失敗**（唔會出「今日無事」版），而且**每半小時重試一次並發警報**。
  已實證屬預期、而且會自癒 —— 用引擎自己嘅判定式實測兩個窗口：

  | 期號 | 窗口（北京時間） | 窗口內判定數 | 結果 |
  |---|---|---|---|
  | `daily:2026-10-07` | 10-06 08:00 → 10-07 08:00 | **0** | 拋 `nothing judged in its window`（引擎 10-07 才上線，該窗口本來冇料） |
  | `daily:2026-10-08` | 10-07 08:00 → 10-08 08:00 | **14** | 關卡不成立 → **10-08 08:00 後第一次排程就出刊**，涵蓋 10-07 全日精選 |

  出刊之後 `composeDueReports` 嘅起點 `first` 會由 `have`（已存在嘅期號）取代，
  所以**唔會再重試 10-07**，警報自動停止。
  → 見到「🔴 今天的日报还没生成」而日期係 10-07，**唔需要做任何維護處理**。

---

## 十、法規與授權

| 項目 | 說明 |
|---|---|
| AIHOT 引擎 | MIT License（Copyright (c) 2026 数字生命卡兹克）。可商用自架；**名字同 logo 不在授權內** |
| AIHOT 公開站資料 | **冇取用**。佢嘅使用規則要求商業用途先取得授權 —— 我哋自己跑引擎，唔受此限 |
| ffmpeg 9.0.2 | 已對官方 SHA256 逐位元驗證（gyan.dev 為 ffmpeg.org 官方指向嘅 Windows 建置來源） |
| edge-tts 7.2.8 | wheel 雜湊與 PyPI 官方逐位元一致；**雲端合成，腳本文字會送去微軟**（你已確認接受） |
| OpenCC | wheel 雜湊與 PyPI 官方逐位元一致 |
| 第三方素材 | 畫面 100% 自己生成，零第三方圖片／影片 |
