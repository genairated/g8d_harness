# SPEC-reply-language — 回覆語言鎖定（不再中途變英文）

> 狀態：草案（2026-11-11）｜任務 `.worktable/TASK.md` §RLANG｜相關：`SPEC-output-style.md`、`SPEC-resilient-cli.md` Part D（CRC-FIX）、`SPEC-chat-background-task.md`

## 1. 現象

近一週（約 2026-11-04 起）對話回覆反覆出現整段或大段英文，即使人設（AGENT 記憶）寫明「一律正體中文」。
典型案例：某客戶工作區 `chat_session_1789970973740`，2026-11-11 10:22 的回覆——開頭三段是英文進度旁白
（"Still looking around…"、"I'm now looking at…"、"The deletion went through…"），後面的正式報告也整段英文。
g8d_harness 本身的對話（`session_1790819071584`）同日也出現英文開頭句。

## 2. 根因（已查證，三個因素疊加）

| # | 因素 | 證據 | 為何是「最近」 |
|---|------|------|----------------|
| R1 | **Claude Code CLI 新版會在一輪中途插入英文的系統提醒**，例如「The user hasn't heard from you in a while — say in a few words what you're doing, then continue.」，模型被要求「先講一句在做什麼」，就用提醒的語言（英文）寫進度旁白；寫了幾句英文後，後續正式回答也順勢沿用英文。 | 2026-11-11 本對話中，Hana 收到這則提醒後立刻寫出一句英文旁白；客戶專案 10:22 的回覆前三段正是這種旁白格式。CLI 版本 2.1.309。 | 這是 CLI 新加的行為，舊版沒有。 |
| R2 | **語言規則只放在「使用者訊息」裡，不在「系統提示」裡。** 平台把人設、記憶、語言規則整包塞進 stdin 的使用者訊息；而 CLI 的系統提示本身是英文，中途提醒也是英文。越靠近「現在」的英文指令，權重越高，壓過了開頭那段中文規則。 | `chatViaClaude`／`_tgSpawnClaude`／排程呼叫點（server.js 約 8778、10389、13341 行）都只帶 `--print --output-format stream-json --verbose --model`，沒有 `--append-system-prompt`。 | 原本就如此，但在 R1 出現前沒有被逼出來。 |
| R3 | **先前的修補沒生效。** `portal/output-styles/pm.md` 已加「最優先規定：一律以正體中文回覆」，但 `ensureBuiltinOutputStyles()` 只在 `~/.claude/output-styles/pm.md` **不存在**時才複製；那份檔早就存在，所以新規定從未送到模型手上。 | `~/.claude/output-styles/pm.md` 搜不到「最優先」。 | 修補寫了、但沒到位。 |
| R4（放大器） | **CRC-FIX（v152）改成收齊整輪所有文字**，中途的英文旁白因此也被串進最終回覆，使用者看得到。舊版只取最後一則，旁白被丟掉。 | v152 server.js 的 CRC-FIX 註解；客戶專案回覆中旁白與正式報告被串在一起。 | 2026-11-10 上線。 |

結論：不是 CLAUDE.md 被偷偷載入。真正原因是 **「CLI 中途英文提醒」＋「語言規則位置太弱」**，再被 CRC-FIX 放大成看得見的英文。

## 3. 設計原則

- **一律只用 AGENT.md／記憶當人設來源**，不另寫 CLAUDE.md（指揮官既定原則，不變）。
- 語言規則改放到 **CLI 官方的系統提示附加管道**（`--append-system-prompt`，業界標準做法、CLI 官方旗標），讓它跟英文系統提示同一層級，並在每一輪都在。
- 若 CLI 有官方「回覆語言」設定（例如 settings.json 的 `language` 欄位），優先採用官方設定；**要先查官方文件證實存在才用，不可臆造欄位**。
- 中途進度旁白與正式回答分開處理：旁白不應混進最終答案。

## 4. 分階段

### RLANG-1 語言規則進系統提示（主修）
- 所有 Claude CLI 呼叫點（對話、Telegram、排程，共三處）共用一個小函式產生語言規則，以 `--append-system-prompt` 帶入。
- 規則內容：一律正體中文（含中途進度旁白、系統提醒要求的簡短狀態句）；技術名詞、程式碼、檔名保留原文；不得輸出簡體。
- 規則文字從 AGENT 記憶的語言設定取得或固定常數皆可，但要只有一份真身。
- Windows 下引數含中文與換行要確認不會亂碼／被截斷（實測）。

### RLANG-2 官方語言設定（查證後才做）
- 查 Claude Code 官方文件（settings、CLI reference）是否有官方的回覆語言設定，或可關閉／調整「久未回報提醒」的開關。
- 有 → 採用並記錄出處；沒有 → 不做，在報告註明「查無官方開關」。

### RLANG-3 output style 修補真正到位
- `ensureBuiltinOutputStyles()`：內建 style 檔內容變更時要能更新已存在的副本（例如比對內容或版本欄位；若使用者自己改過的副本，不可蓋掉——需設計判斷方式並說明）。

### RLANG-4 旁白與答案分開（配合 CRC-FIX）
- 解析整輪文字時，區分「緊接工具呼叫之前的短旁白」與「最後的正式回答」。
- 預設：最終回覆只保留正式回答；旁白另存為進度資訊（可在畫面以收合或淡色呈現，或不顯示）。
- **不可破壞 CRC-FIX 的目的**：真正的答案若被背景指令拆成多段，仍要收齊。判斷依據需以實際 stream-json 結構驗證，不用猜。

### RLANG-5 測試
- 單元測：語言規則引數組裝、旁白／答案切分（沿用 CRC-FIX 的測試案例並新增「中途英文旁白」案例）。
- 真呼叫：用一個會觸發長時間工具的 prompt 實跑，確認旁白與答案都是中文。
- `boot-smoke.ps1` 通過。
- 🧑‍✈️ 指揮官手動驗證（Deploy 後由指揮官勾）。

## 5. 不做／護欄
- 不 Deploy；上線時間由指揮官決定。
- 不新增 CLAUDE.md。
- 不起第二顆完整 server 實例做測試（見記憶鐵則：用隔離埠鏡射或 temp `HARNESS_HOME`）。
- 不 git commit。

## 6. 開放決策
1. 旁白要「完全不顯示」還是「收合顯示」？預設收合顯示（保留透明度），指揮官可改。
