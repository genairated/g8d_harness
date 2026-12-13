# SPEC-chat-topic-index — 對話列表狀態一致＋「各處對話」總覽與跳轉

> 版本 v0.1｜2026-11-12｜Charles 拍板｜任務 `.worktable/TASK.md` §CTI
> 相關規格：`SPEC-view-chat-context.md` §7（CTX6 主題對話的歷史續接與清單隔離——本規格的資料基礎）、`SPEC-chat-background-task.md`（對話中排程的計數徽章）、`SPEC-floating-chat.md`（頭像浮動對話）、`SPEC-list-index.md`（IDX-CHAT 對話目錄）。

## 1. 問題

1. **狀態顯示不一致**：AI 對話的「頁籤」在 Hana 思考中會亮小藍點，「對話列表」沒有；對話中的背景排程數字目前列表有、頁籤也有程式（`chatRunningCountFor`），但指揮官實際感受是兩邊不一致，需實測確認是否有漏更新。
2. **看不到「曾經在哪裡跟 Hana 聊過」**：CTX6 依指揮官拍板，把各功能裡（文件、文件庫、排程、問題回報、白板、會議、專案管理、UI 設計……）透過頭像進行的「主題對話」從 AI 對話列表排除。排除是對的，但現在沒有任何地方能總覽這些對話、也無法從對話快速回到那個地方。

## 2. 已拍板的決策（2026-11-12）

| # | 題目 | 決策 |
|---|---|---|
| D1 | 狀態一致 | 頁籤與列表**用同一套規則**：思考中都顯示小藍點；兩邊都顯示對話中背景排程的執行中數字。頁籤已關、但伺服器上仍在回覆中的對話，列表也要能顯示藍點。 |
| D2 | 入口位置 | 放在 AI 對話列表上方，加切換「一般對話／各處對話」。不另開新頁。 |
| D3 | 點選行為 | 點「各處對話」的一筆 → **在右側照一般對話一樣只顯示對話內容，且可以直接接續對話**。另外提供明顯的「前往」動作，跳到該文件／功能清單／頁面。 |
| D4 | 跨處同步 | 同一段主題對話可能同時出現在「AI 對話頁」與「該功能的頭像浮動對話」。在 AI 對話頁接續後跳過去打開頭像對話：**若 Hana 還在思考就顯示思考中；有新回覆要立即出現**；並比照 AI 對話提供「刷新對話」按鈕當保底。反方向（在浮動對話裡講、回 AI 對話頁看）亦同。 |
| D5 | 清單層級的對話 | 在某功能的「清單本身」（沒點進任何一筆）聊過的也列出，但與「單筆」分開標示（例：「排程清單」vs「排程：每日 Spam 巡檢」）。 |
| D6 | 已不存在的對象 | 文件被刪／改名、排程被刪等找不到原對象者，標「已不存在」：仍可看、可接續對話，「前往」停用並說明原因，不得點了出錯。 |
| D7 | 舊資料 | **不回填**（沿用 CTX6 §7.5）。CTX6 之後的主題對話都已記錄位置，可直接列出；更早、沒留下位置的舊對話維持在一般對話列表。 |

## 3. 設計

### 3.1 狀態一致（CTI-1）

- 列表藍點的資料來源：① 已開頁籤者直接沿用該頁籤的 `inFlight`；② 頁籤已關者，向伺服器詢問「目前正在回覆中的對話 sessionId 清單」。**先找現成的**（`/api/chat/queue`、對話 pending／job 追蹤、`chat-task-changed` 事件流），有就用，沒有才在既有路由旁加一支輕量查詢（只回 sessionId 陣列，依當前工作區過濾）。
- **實作（CTI-1）**：現成能力＝`GET /api/jobs`（目前執行中的對話 job，含 `sessionId`、`workspace`），前端依工作區過濾，**未新增路由**。頁籤與列表共用 `chatIsThinking(sessionId)`（有頁籤看 `inFlight`，否則看伺服器 job 集合）、`chatThinkingDotHtml()`、`chatBgBadgeHtml()`。對話頁開著時每 5 秒檢查 job 集合，有變才重繪列表；送出、回覆結束／失敗、背景任務數字變動、停止背景任務後也立即重繪。
- 狀態變化時列表要跟著重繪（回覆開始／結束、背景排程數字變化），不可只在載入時算一次。
- 排程數字：先實測頁籤與列表是否真的不一致；若不一致，找出漏更新的地方修好，兩邊共用同一個計算函式。

### 3.2 各處對話資料（CTI-2）

- 後端在既有 `GET /api/chat/history` 加參數 `scope=topic`（預設維持現狀＝一般對話，不影響任何既有呼叫者）。回傳本工作區所有主題對話：`sessionId`／`title`／`updatedAt`／訊息數／`contextKind`／`contextKey`／`contextLabel`，以及舊式欄位 `filePath`／`meetingId`／`pmProjectIds` 也歸成對應的 kind（檔案、會議、專案管理）。
- 走 IDX-CHAT 的對話目錄（`portal/chat-index.js`），不可逐檔掃描。
- 每筆附「對象是否還存在」判斷結果（D6），判斷要便宜（查目錄／檔案存在即可）；判斷不了的標「不確定」而不是當作存在。
- 遵守工作區隔離（只回當前工作區的對話）。
- **實作（CTI-2）**：`chat-index.js` 的 `toTopicList(items, existsFn)`；目錄原本就有所有需要的欄位（`msgCount`、`contextKind/Key/Label`、`filePath`、`meetingId`、`pmProjectIds`），不需改目錄結構。排程產生的對話（`origin:'schedule'`）不列入。回傳多出 `kind`／`key`／`label`／`level`／`exists`。`level:'list'`＝key 尾段是 `list`／`none`／`explorer`、或 kind 為 notes／usage；其餘為 `item`。`exists` 由 server.js `makeTopicExistsFn(wctx)` 判斷（每次請求各資料只讀一次）：清單層級＝true；file＝檔案是否存在（路徑須在工作區內，否則 null）；meeting＝會議資料夾；pm＝專案是否都在；schedule＝排程是否存在；issue＝問題單是否存在；其他 kind（uidesign／whiteboard 等）目前判斷不了＝null，前端標「不確定」。

### 3.3 列表切換與顯示（CTI-3）

- 列表上方切換「一般對話／各處對話」，記住上次選擇。
- 各處對話依功能分組（文件、文件庫、排程、問題回報、白板、會議、專案管理、UI 設計……），組內依最後對話時間排序；每筆顯示名稱、時間、訊息數，**同樣有藍點與排程數字**（共用 CTI-1 的函式）。
- 點選 → 以頁籤開啟該 session（沿用 `openTabForSession`），可接續對話。接續時必須保留原本的主題脈絡（送出時帶回該 session 的 context），不得因為在 AI 對話頁送出就把它變成一般對話、也不得讓它跑回一般對話列表。
- 頁籤／對話標頭提供「前往」按鈕（D3）；已不存在者停用並顯示原因（D6）。
- **實作（CTI-3）**：`views/chat.js` 列表上方加切換鈕，選擇存 `localStorage.hana_chat_list_mode`。各處對話依 kind 分組（組間依該組最新一筆排序，組內新到舊），每筆顯示對話標題、對象名稱、「清單／已不存在／不確定」標籤、日期、訊息數、藍點與排程數字。點選呼叫 `openTabForSession(sessionId, topic)`，頁籤記住 `tab.topic`；送出時 `chatTopicSendFields()` 帶回 `filePath`／`meetingId`／`pmProjectIds`／`context{kind,key,label,payload}`（單筆的 file／meeting／schedule 另補 payload，供提示詞使用；其餘 kind 目錄沒存 payload，只帶 kind／key／label）。伺服器 `saveChatSession` 本來就會保留既有的 contextKind／filePath 等，所以接續後不會跑回一般對話。「前往」按鈕（`#chat-goto-btn`）只在主題對話的頁籤出現，CTI-4 前一律停用並說明原因。

### 3.4 跳轉（CTI-4）

- 每種 kind 定義「怎麼到那裡」：路由路徑＋要選中的那一筆＋**自動打開頭像浮動對話並續接「這一個」sessionId**（不是跳出續接選單讓使用者再選一次）。
- 文件、排程已有直接打開某一筆的能力，其餘逐一確認；做不到精準定位的 kind，至少跳到該功能清單並明講「只能跳到清單」，不可靜默跳錯地方。
- 清單層級的對話（D5）跳到該功能清單本身並打開頭像對話。
- **實作（CTI-4）**：
  - `router.js`：`navigate()` 改回傳 Promise（可等檢視掛好）；新增 `router.openItem(key)`，呼叫目前檢視 export 的 `openItem(key)`（沒有則回 false）。
  - 各檢視新增 `export async function openItem(key)`：`documents.js`（經 `window.gotoDocByMdPath`，比對 md 路徑選中該份）、`meeting.js`（經 `window.gotoMeetingById`）、`schedule.js`（`schedOpenDetail`）、`issues.js`（`selectIssue`）、`whiteboard.js`（`loadBoard`，最多等引擎載入 10 秒）。找不到那一筆會丟錯，由 `gotoTopicChat()` 轉成提示、停在清單，不靜默跳錯。
  - `index.html`：`CHAT_TOPIC_GOTO` 對照表（kind → 路由／名稱／能否精準）、`chatTopicGotoInfo()`、`renderGotoButton()`（已不存在或不支援者停用並寫明原因）、`gotoTopicChat()`、`openFloatChatForSession()`（直接續接該 sessionId，不跳續接選單；脈絡優先用檢視即時的 `getChatContext()`，key 對不上才用對話記錄的位置組出）。提示（toast）會寫明「前往這一筆／前往清單／只能跳到清單」。
  - 文件特例：登錄表找不到該路徑（例如 wiki 一般檔案）→ 退回檔案檢視（wiki）開該檔並提示。
  - **各 kind 能跳到哪一層**：

| kind | 路由 | 單筆 | 清單層級 | 備註 |
|---|---|---|---|---|
| file（文件） | /app/documents | ✅ 選中該份 | — | 登錄表找不到 → 退回 /app/wiki 開該檔 |
| schedule（排程） | /app/schedule | ✅ 開詳情頁 | ✅ 排程清單 | |
| issue（問題回報） | /app/issues | ✅ 選中該筆 | ✅ 問題清單 | |
| whiteboard（白板） | /app/whiteboard | ✅ 開該張 | — | 目錄無法判斷存在（標「不確定」）仍可前往 |
| meeting（會議） | /app/meeting | ✅ 開該場 | — | 會議清單載入需最多 3 秒 |
| pm（專案管理） | /app/pm | ❌ 只能到清單 | — | 勾選甘特圖專案沒有可呼叫的開啟函式 |
| uidesign（UI 設計） | /app/uidesign | ❌ 只能到清單 | ✅ | 模式（元件／畫布／流程）切換未提供對外入口 |
| notes／usage／codegraph／docgraph | 各自路由 | — | ✅ 只有清單層級 | |
| 其他未知 kind | — | 停用並說明 | — | 「這種對話還不支援前往」 |
| 任何 kind 且對象已不存在 | — | 停用並說明 | — | D6 |

### 3.5 跨處同步（CTI-5）

- 浮動對話打開或續接某 session 時，若該 session 正在回覆中，顯示思考中狀態，並在回覆完成時自動載入新訊息（沿用 AI 對話頁現有的回覆到達／刷新機制，不另造一套）。
- 浮動對話加「刷新對話」按鈕，行為同 AI 對話頁（重新讀這個 session 的歷史）。
- AI 對話頁的頁籤若開著同一個 session，浮動對話那邊有新回覆時，頁籤也要能更新（至少切回時自動重讀）。
- **實作（CTI-5）**：
  - 進行中判斷沿用 CTI-1 的 `fetchChatInflight()`（既有 `GET /api/jobs`）加頁籤 `inFlight`，不新增路由。`fcResume()` 讀完歷史後呼叫 `fcWatchSession()`：進行中就顯示「思考中…」並每 1.5 秒檢查，結束後重讀歷史、補上新訊息、重繪對話列表。浮動對話自己送出時先停止監看（回來的歷史已含最新）。
  - 浮動對話標頭新增「刷新對話」按鈕（`fcRefresh()`）：停止監看→重讀該 session→再判斷是否仍在回覆中（讀取失敗時保留現有訊息）。
  - 反向：浮動對話送出成功後 `chatMarkTouchedByFloat(sessionId)` 記下該 session；AI 對話頁開著且該頁籤是目前頁籤就立刻 `refreshActiveChatTab()`，否則在 `switchTab()`／`loadChatHistoryList()`（含對話頁重新掛載）時補讀。頁籤自己正在回覆（`inFlight`）時不重讀，避免蓋掉進行中的狀態。
  - 兩處同時送出：不加鎖，兩邊都走 `POST /api/chat`，由伺服器既有的每條對話佇列（CMQ）處理。

## 4. 明確不做

- 不回填 CTX6 以前的舊對話位置（D7）。
- 不做「手動把某段對話歸到某處」的功能。
- Telegram 端不受影響。

## 5. 分階段

| 階段 | 內容 |
|---|---|
| CTI-1 | 列表與頁籤狀態一致（藍點＋排程數字） |
| CTI-2 | 後端各處對話清單（含存在判斷） |
| CTI-3 | 列表切換、分組顯示、在右側接續對話且保留主題脈絡 |
| CTI-4 | 「前往」跳轉＋自動打開並續接該對話 |
| CTI-5 | 浮動對話的思考中狀態、新回覆即時顯示、刷新按鈕 |
| CTI-6 | 自測（隔離埠鏡射＋Playwright＋BOOT-SMOKE）、規格依實作修正 |

## 6. 風險（誠實揭露）

- 同一段對話可能同時被兩處送出（AI 對話頁與浮動對話各送一則）。沿用既有的連續送訊息佇列（CMQ），不另做鎖；若實測發現衝突，記錄下來回報，不擅自加鎖。**實測結果（CTI-6）**：自測用攔截的假回覆驗證了「前往」「思考中」「刷新」「反向重讀」，**沒有用真模型同時從兩處送出**，所以兩處同時送出是否會互相蓋掉訊息**尚未實測**。已知的潛在風險：兩處各自帶著自己手上的整份訊息陣列送出，伺服器端是否一律以佇列／硬碟為準，需指揮官實機驗證時留意（驗證方式：AI 對話頁與頭像對話對同一段各送一則，兩邊刷新後訊息是否都在）。
- 跳轉精準度取決於各功能是否支援「直接打開某一筆」。**實測結果（CTI-6）**：文件、排程、問題回報、白板精準；會議程式已接但隔離測試資料裡沒有真實會議，只驗證了「已不存在 → 停用」；專案管理、UI 設計系統、便條貼等只能到清單（§3.4 表）。
- 白板精準跳轉須等白板引擎載入（最多 10 秒），逾時會提示並停在白板清單。

## Changelog

- v0.1（2026-11-12）：初版，Charles 拍板 D1～D7。
- v0.2（2026-11-13）：CTI-1～3 實作完成，§3.1～§3.3 補上實作細節（沿用 `/api/jobs`、`scope=topic`、存在判斷規則、列表切換）；尚未 Deploy。
- v0.3（2026-11-13）：CTI-4／5 實作完成並自測（隔離埠 3399＋Playwright 全過、BOOT-SMOKE PASS），§3.4 補各 kind 跳轉層級表、§3.5 補實作、§6 補實測結果與未實測項（兩處同時送出）；尚未 Deploy。
