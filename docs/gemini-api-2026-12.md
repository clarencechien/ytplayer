# Gemini API 盤點與新版實測（2026-12-04）

> 狀態：**已採用**（text 路由換 `gemini-3.8-flash`；看片路由維持 `gemini-3.6-flash`）。
> 觸發：`model-reeval-sop.md` §1「3.5-flash 被標 deprecated」+「3.7-flash（→3.8）補檔位」的變形 —— 3.8 雖無 minimal，但 `low` 實測 thoughts=0。

## TL;DR
1. **線上其實已經不是 3.5-flash 了**：`gemini-3.5-flash` 自 2026-10-08 被官方標 deprecated，端點不關、**自動轉送到 `gemini-3.6-flash`**。實測回應的 `modelVersion` 全是 `gemini-3.6-flash`。repo 沒記錄 `modelVersion`，所以這件事兩個月來無聲無息。
2. **`gemini-3.8-flash`（thinkingLevel=`low`）在同片 3 次重複中全面勝出**：tokens −39%、重試 8.7→2.7、回聲對位攔截 3.7→0、耗時持平、人工抽樣品質持平偏好。
3. **gemini-4-hydrogen 不划算**：`low` 仍燒 ~35k thoughts／片，成本 1.7 倍，品質沒有更好（且常留英文原名）。
4. **換 3.8 時有一個坑**：3.7/3.8/4.x **不支援 `minimal`**，現行 `llm.ts` 被 400 拒絕後會「拿掉 thinkingConfig 重試」= 退回模型預設 `high` 思考 → 正是 2026-08 帳單事故的形狀。換模型必須同時在 `wrangler.jsonc` 設 `GEMINI_THINKING_LEVEL: "low"`。

## 1. 盤點（repo 內所有 Gemini 用法）
- 無 SDK，全部直接打 REST `https://generativelanguage.googleapis.com/v1beta/models/{model}:…`，header `x-goog-api-key`。
- 模型：`worker/wrangler.jsonc` `GEMINI_MODEL = "gemini-3.5-flash"`；程式內 fallback 同名（`jobs.ts` 166/286/415/612、`index.ts`）。`?model=` 可單輪覆寫。

| 用途 | 位置 | 端點 | 參數 |
|---|---|---|---|
| text 路由（修稿／glossary／翻譯／補譯／壓縮） | `worker/src/llm.ts` `geminiGenerate`，經 `jobs.ts` makeLlm | `:generateContent` | temperature 0.2、`responseMimeType: application/json`、`thinkingConfig.thinkingLevel` 預設 `minimal`（env `GEMINI_THINKING_LEVEL`／`GEMINI_THINKING_BUDGET` 可改）；400 含 thinking/invalid argument → 拿掉 thinkingConfig 重試 |
| video 路由（看片） | `worker/src/watch.ts` `makeGeminiWatch` | `:generateContent` | `fileData` YouTube URL + `videoMetadata` 時間窗、temperature 0.3、`maxOutputTokens 32768`、`mediaResolution`（預設 MEDIUM）、`responseSchema`；**刻意不設 thinking** |
| 片長探測 | `watch.ts` `probeDuration` | `:countTokens` | YouTube `fileData` |
| 費用估算 | `index.ts` `COST_IN/OUT_NTD_PER_M` 預設 47/280（= $1.50/$9.00×31） | — | — |

## 2. 官方現況（ai.google.dev → 現轉到 aistudio.google.com/docs，2026-12-04 讀取）
| 模型 | 狀態 | 牌價 in/out（$/M） |
|---|---|---|
| gemini-3.5-flash | **deprecated 2026-10-08，自動轉 3.6-flash**，無關閉日 | （價目表已無此列） |
| gemini-3.6-flash | Stable | **$0.75/$3.75 至 12/31，2027-01-01 起 $1.50/$7.50** |
| gemini-3.7-flash | deprecated 2026-10-08，自動轉 3.8-flash | — |
| gemini-3.8-flash | GA 2026-09-02 | 同 3.6：$0.75/$3.75 → 2027 起 $1.50/$7.50 |
| gemini-3.5-flash-lite | GA | $0.30/$2.50 |
| gemini-4-hydrogen | GA 2026-11-12 | $1.50/$7.50 |
| gemini-4-neon / carbon | GA 11 月 | $3/$15、$4/$20 |
| gemini-4-argon | deprecated，**2026-12-15 轉 4-carbon** | $4/$20 |

- thinking：changelog 說 `thinking_level` 取代 `thinking_budget`；Gemini 4 系列檔位是 low/medium/high(預設)/xhigh。實測 3.7/3.8/4-hydrogen/4-neon 對 `minimal` 回 400「Thinking level MINIMAL is not supported」。
- YouTube fileData、mediaResolution：8–12 月 changelog 無變動。countTokens 在 3.5→3.6 與 3.8 結果相同。
- v1beta 仍是正式路徑，沒有影響本專案的破壞性改動。

## 3. 實測（text 路由，同片 A/B）
- 方法：`ab-runner`（不碰 production）× 每組 3 次。樣本用 repo 內 fixture `-a0ecQMq-rM`（英文 ASR，707 cue → 241 句，有詞級時間，「標了預算=47」確認字數預算有啟動）。**未用 SOP 指定的 hK9fypJKHyY**：本 session 沒有 INGEST_KEY 抓不到 source.json，所以數字不能跟 8 月的歷史表直接比，但三組彼此可比。
- 費用以 **2027 正價** 估（12 月促銷價實付約一半）。

| 指標（mean, min–max） | 現行 3.5→實為 3.6（minimal） | **3.8-flash（low）** | 4-hydrogen（low） |
|---|---|---|---|
| 未譯 | 0 | 0 | 0 |
| warnings | 1（1–1） | 0.67（0–1） | 0 |
| 回聲對位攔截 | 3.67（2–6） | **0**（0–0） | 0 |
| 重試 | 8.67（8–10） | **2.67**（2–3） | 3 |
| CPS 超標 | 3.3（2–5） | 4（2–7） | 3.7 |
| 漂移 | 0.33 | 0 | 0 |
| thoughts | 0 | **0** | ~35,500 |
| tokens | 88k（82–97k） | **53.6k**（50–57k） | 92.8k |
| 耗時 | 57–68s | 55–59s | 84–88s |
| NT$／片（2027 價） | 7.78 | **5.20** | 13.54 |

依 SOP 判讀（候選 mean 超出基準 min–max 才算有差）：3.8 的 tokens、重試、回聲攔截三項都落在基準區間外 → **確實有差，而且是好的方向**。

人工抽樣 14 句（run-1）：
- 現行（3.6）把 "Anomaly 0" 譯成「異常處置**一號**頻道」（0→1，事實錯），另有「額」錯字、禁用詞「數據」殘留。
- 3.8 保留「0」，語氣最自然；但把 "Tower Lead" 自行補成「發射塔超低溫推進劑組」（加料，同一錯在兩句）。
- 4-hydrogen 偏直譯，常留英文原名（Exmouth、Starship）。
- 三者都沒有對錯句；OpenCC 中國用語提示三者都有（程序、參數、設備…），差不多。
結論：品質持平，3.8 略優；不是換模型就能解決的那種差距。

## 4. 沒測到的
- **video 路由**（看片）沒測：成本約 30 倍，且它也吃 `GEMINI_MODEL`，換 3.8 會一起換掉。看片刻意不設 thinking → 3.8 預設 high，成本結構未知，建議換之前先用一支短片 A/B，或讓看片另設模型變數。
- 只測了一支英文片；日文 ASR（9gHJwbSHPus）沒測。

## 5. 決策與落地

1. **text 路由 → `gemini-3.8-flash`**（`wrangler.jsonc` `GEMINI_MODEL`）。thinking 不在 vars 寫死：
   預設仍送 `minimal`，被拒時 `llm.ts` 自動爬到 `low` 並記在 isolate 內。這樣 `?model=gemini-3.5-flash-lite`
   之類的 A/B 仍拿得到最低檔位，不會被一個寫死的 `low` 多燒 thoughts。部署後實測（ab-runner，不設 level）：thoughts 0。
2. **thinking 退回邏輯改成階梯**：minimal → low → 丟錯。**永不再送「不帶 thinkingConfig」的請求**
  （= 模型預設 high 思考，2026-08 帳單事故的形狀，而且不報錯）。budget 被拒先換成 level minimal。
3. **看片路由獨立變數 `GEMINI_WATCH_MODEL`**（預設 `gemini-3.6-flash` = 換模型前實際在跑的）。
   看片刻意不設 thinking，換 3.8 等於換成 3.8 的預設思考 —— 沒有同片 A/B 前不動。
4. **記錄實際服務的模型**：回應的 `modelVersion` → `status.json` 的 `servedModel` → `/admin` 路由欄小字、ab-runner 每輪印「實際模型=」。
5. 費率預設改 $1.50/$7.50（46.5/232.5 NT$/M）；ab-runner `RATES` 補上 3.8／4-hydrogen，未知模型改以 4-carbon 價保守估。
6. ab-runner 新增 `SOURCE_FILE=<本機 source.json>`（沒有 INGEST_KEY 也能跑）與 `GEMINI_THINKING_LEVEL` 變因。

## 7. 看片路由（2026-12-04 追加）

兩支 kvsplayer 遷移來的韓綜，每組各跑 1 次（本機 runner，不寫回線上）。費用以 2027 年正價計算。

| 組別 | agsMU6MPMc8（10.8 分，訪談） NT$／對白／字卡／超過 10 秒的長句 | p8ddvg3BU3k（12.2 分，字卡型） NT$／對白／字卡／超過 10 秒的長句 |
|---|---|---|
| 3.6 預設思考（原設定） | 8.93／88／20／12 | 11.15／116／75／5 |
| 3.6 low | 5.96／142／22／1 | — |
| 3.8 預設思考 | 5.79／122／28／5 | — |
| **3.8 low（採用）** | **5.80**／128／33／2 | **7.20**／165／93／0 |
| 4-hydrogen 預設思考 | 12.85／179／38／0 | 13.62／204／100／0 |
| kvsplayer 舊成品 | —／91／30／6 | —／171／87／0 |

- **影片實際約 100 tok/秒**（MEDIUM），不是文件寫的 300。舊估算「30 分鐘 ≈ 54 萬 token」高估了 3 倍：一支 30 分鐘的片約 NT$20–25（2027 年價）。
- 預設思考在看片上是**負作用**：會把 3～4 句對白併成一條長字幕、漏掉字卡，思考費還佔總成本 4 成。
  sukemu 的「視覺任務降思考會穩定地歪」這次沒有重現。不過 sukemu 的任務是座標，跟這裡不同，所以換別類視覺任務時仍要重測。
- 4-hydrogen 最細，但多抓的大多是極短的回話和「?」「...!」這類只有符號的字卡。費用約是 3.8 low 的 1.9 倍，不划算。
- 尚未驗證：時間軸準不準（沒有逐句對畫面）；每組只跑 1 次。
- 成品與數據放在專案檔案 `gemini-eval/watch-*/`。

## 6. 下一次該重測的時機
- ~~看片路由換模型前先做同片 A/B~~：已做，見 §7。
- 2027-01-01 促銷結束：3.6/3.8 同價，結論不變；但 `/admin` 的估算從那天起才「剛好」，12 月內是高估一倍。
- 日文 ASR 樣本（`9gHJwbSHPus`）還沒用 3.8 跑過 —— 有 INGEST_KEY 時補一輪。
