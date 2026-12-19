# status-pane

Claude Code 的 function-hooks mod，用來取代原生的 `statusLine`（cc-statusline 的 `statusline.js`）：

- **右側 pane**：卡片式儀表板。卡片用引擎畫的 `Box`，進度條用 truecolor 的 `Raster`。卡片包括 PROGRESS（NOW 列：目前的工具與經過時間；BG 列：背景 shell、排程等了多久；權限對話框：-p 下 PermissionRequest 沒有觸發、TUI 還沒驗，PERM 列固定印 `n/a（原因）`）、CONTEXT、5H、7D、COST、GIT、ACTIVITY、SYSTEM、SYNC，依寬度自動排成 1、2 或 3 欄，超出高度時用滑鼠捲動。
- **ACTIVITY 的 in-flight 列**：本 session 還在跑的 subagent 數，不設固定上限。要警示就設環境變數 `STATUS_PANE_INFLIGHT_WARN=<正整數>`（可放在 `settings.json` 的 `env`），超過該數時變紅色 `N over T`；沒設、空白、0、負數或非整數都不警示。標 running 超過 30 分鐘的列為 `stale`，不計入。
- **GIT HYGIENE 卡**（kind `git-hygiene`，#151）：列出本機最近的重要警告，最多 5 筆，最新在最上面，跨所有 session 共用，每筆顯示距今多久、repo 名稱與警告第一行；來自子任務（包括 workflow 子任務）的標 `背景`，超過 30 分鐘的標 `舊` 並仍顯示；預設開啟，`"hygiene": false` 關閉。只記重要警告（NOT RECORDED、PARTIAL STAGING、NOT ATTRIBUTABLE、push 的 WARN）：只有 BRANCH、REF AGE、RENAMES、NOTE、OK、SKIPPED 或 N/A 的執行不會寫入，檔案維持原狀。沒有紀錄時顯示「還沒有警告紀錄」；格式錯誤或收集失敗時顯示讀取器的 `n/a（原因）` 並算一個錯誤。hook 自己的輸出仍然印出每一行。
- **prompt 下方提示行的尾巴**：一行精簡資訊，例如 `ctx 4% · 5h 20% · 7d 74% · $0.33 · 21:09`，被 `/diff` 或其他 pane 擋住時仍看得到。

詳細規格、資料對應與測試路徑矩陣在 [`hooks/SPEC.md`](hooks/SPEC.md)。

## 需求

- Claude Code 2.1.294 以上，環境變數 `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1`（可放在 `~/.claude/settings.json` 的 `env`）。
- 全螢幕介面（settings 的 `"tui": "fullscreen"`），pane 才會貼在右側；主畫面模式下它會出現在 prompt 上方。
- 部分欄位讀的是 cc-statusline tracker hook 寫在 `/tmp/claude-*-<sid>.*` 的檔案：`subagent-tracker`、`file-tracker`、`message-tracker`、`summary-updater`、`compact-monitor`，加上 `~/.claude/hooks/mcp-status-refresh.js`。缺少的話，對應的列會顯示 `n/a (… hook not configured)`。

## 安裝

**同一台機器只能選一種方式。** 兩種都用的話，mod 會跑兩份：出現兩個 pane 分頁、提示行重複，修改行數也會被算兩次，寫進共用的統計檔。作者的機器已經透過同步的 settings 用第二種方式（`CLAUDE_CODE_PLUGIN_DIRS`）載入，所以不要再用 marketplace 安裝。要改用 marketplace，先從 `settings.json` 拿掉 `CLAUDE_CODE_PLUGIN_DIRS`。

用 marketplace 安裝（適合沒有同步這份 settings 的機器）。這是 private repo，該機器要有可以讀取它的 `gh`／git 認證。在 Claude Code 的 prompt 輸入：

```
/plugin install status-pane --marketplace aa1287221/status-pane
```

或直接從資料夾載入，在 `~/.claude/settings.json` 加上：

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "~/.claude/plugins/status-pane" } }
```

這種方式下，資料夾內容有修改就會自動重新載入。

## 使用

- session 開始時 pane 會自動打開：終端機至少 144 欄才會打開；手動開過一次、而且之後沒有手動關掉的話，降到 110 欄。
- 手動打開或叫回來，輸入 `/status-pane`。
- `/progress`：回合進行中也立即印出目前的工具與經過時間，以及背景工作（來源是上一次回合結束的快照）（和 PROGRESS 卡同一份資料，不經模型）；資料缺失時印 `n/a（原因）`。
- `~/.claude/cc-statusline-rows.json` 可以逐列關閉；設成 `"enabled": false` 會整個停用，什麼都不收集、不寫入。
- CONTEXT 卡永遠顯示 `/compact` 門檻提示（取不到用量時只顯示原因）：用量未達時是淡色的 `達 60% 建議 /compact`（卡片太窄時會換行），達到門檻（預設 60%，`STATUS_PANE_CTX_AT`，1–99）起轉成警示色。門檻取自引擎實際 auto-compact 的視窗，不是模型的完整視窗：依序是環境變數 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`、settings 的 `modelSettings.<模型>.autoCompactWindow`、`autoCompactWindow`，都沒設才用模型的視窗；視窗比模型小時，提示會多帶門檻的 token 數，例如 `(240.0K)`。預設 observe：只計算與顯示，不碰輸入框；`STATUS_PANE_CTX_SUGGEST=1` 才會把 `/compact …` 預填進輸入框（不自動執行），`=0` 停用建議、保留提示。
- 壓縮保留清單（`session.compact` hook）：壓縮時把這個 session 還沒做完的 task、寫過或改過的檔案、讀過或寫過的 `handoff-*.md` 的路徑，附加在給摘要模型的指示後面（先放你自己打的 `/compact` 文字，空一行，再放清單；auto 壓縮沒有你的文字，就只有清單）。預設 observe：只計算並記錄「會附加什麼」，引擎收到的東西一個字都不改；`STATUS_PANE_KEEP=1` 才會真的附加，`=0` 只旁路壓縮這一步（不讀檔、不寫 `keep`，照原樣壓縮），rows 檔的 `"enabled": false` 也是；這兩個開關都不停止記錄寫過的檔案與讀過的 handoff（`tool.call` hook 照常寫進 state 的 `kept`）。precompute（提前算好、留給下一次壓縮用的摘要）預設回 `{ skip }`，因為那份摘要會凍結清單；`STATUS_PANE_KEEP_PRECOMPUTE=rewrite` 改成照常附加（代價是清單可能過時）。只處理主對話；任何錯誤或 4 秒內沒結果，一律照原樣壓縮。CONTEXT 卡在提示下多一列 `keep`，`/keeplist`（只讀 state，不經模型、不讀檔）印出開關、最近一次壓縮的各來源與完整文字。
- WAITING 卡預設開啟（見 #28）：讀 `~/.claude/projects/-project/references/side-files/waiting.<host>.json`，列出所有機器尚未關閉的等待項目（超過 7 天標 DUE）；最多讀 16 個機器檔（依檔名排序），超過的不讀，卡片與提示行也都不提示（已知限制）；沒有項目時顯示「沒有登記」；提示行最前面加 `WAIT N`，但 SYNC 段有顯示時，SYNC 段排在它前面（`SYNC -3 PULL · WAIT 1 · …`）。卡片只讀、不寫入；`"waiting": false` 關閉卡片與提示段。
- 加上 `"fixture": true`（只認布林 true，`1`、`"yes"` 不算）會多出一張 FIXTURE 卡，讀 `$TMPDIR/claude-side/fixture.json`（side file 契約的示範，預設關閉）；檔案缺少、過期或損毀時，卡片顯示 `n/a（原因）`。
- SYNC 卡（claude-memory 與 `origin/sync-data-v2` 的領先／落後、上次 push 與 fetch 時間）預設開啟，提示列也會先顯示 `SYNC -N PULL`（檔案比對可讀時，提示列改顯示檔案比對的 `SYNC 收N 送N 衝突N 已停`，見 SPEC）。資料來自 `~/.claude/scripts/hooks/sync-status.py`，只讀本地 ref，不連網。沒有這支 producer 的機器上，卡片顯示 `n/a（缺檔）`；mod 執行中且卡片開啟時，mod 每 5 分鐘自己啟動一次 producer（#91），所以閒置時也不會過期；超過 15 分鐘沒有重寫（mod 沒在跑，或 producer 一直失敗）則顯示 `n/a（過期 …）`。缺檔是預期中的狀態，只顯示、不算錯誤；過期時看 mod 最近一次完成的 producer 刷新：失敗了（非 0 結束、逾時、啟動或檢查被拒絕）算 SYSTEM 的一個錯誤，沒有失敗或還沒完成過任何一次就只顯示、不算錯誤（#123）；卡片關閉時的 tick 不算一次刷新，不改變這個結果。其他 n/a（收集失敗、格式錯誤、檔案損毀等）算 SYSTEM 的一個錯誤。要關掉就在 `~/.claude/cc-statusline-rows.json` 加上 `"sync": false`，卡片、提示列的 SYNC 段與可能有的錯誤都會一起消失，mod 也不再每 5 分鐘啟動 producer。SYNC 卡下方另列本機與 `sync-data-v2` 的檔案比對（比對的年齡、收、送、衝突、可合併、不會備份、已停），資料來自 `~/.claude/scripts/sync_watch.py` 寫的 `sync-watch.json`（TTL 1 小時，#303）：檔案不存在時不顯示這些列，過期時顯示原因，兩者都不算錯誤；其他 n/a 算一個錯誤。

## 開發

```
claude plugin validate .
claude plugin test .
```

測試是 `hooks/*.test.ts`，跑在 `claude-code/testing` 測試套件上，不需要 fs、process 或網路。
