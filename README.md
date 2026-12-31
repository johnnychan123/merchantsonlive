# 多商戶直播帶貨平台｜前後端 Monorepo 基礎框架

本儲存庫為多商戶直播帶貨平台的開發與相容性驗收框架，採用 Bun 單一工作區管理
React + Vite 前端（`apps/web`）、NestJS 模組化單體後端（`apps/api`）及共用契約套件（`packages/contracts`）。

> **重要提醒**：基本啟動與互通檢查僅確認「當次前後端連線回覆」，**不代表**六組相容性驗證已通過，也不構成商城業務開發或上線許可。

---

## 先決條件

請於**個人隔離的 Linux 開發環境**（個人專用網路命名空間或單人專用虛擬機）準備下列工具：

- **Bun** `1.3.5`
- **Podman** `4.9.3`（`rootless: true`），且本人的使用者 socket 已啟動（例如 `/run/user/<uid>/podman/podman.sock`）
- **外部 Compose 提供者**（須由本人以絕對路徑明確設定 `PODMAN_COMPOSE_PROVIDER`，不可由 `PATH` 猜測）
- **管理端唯讀隔離證據**：共用主機上須由管理端提供 root 擁有的唯讀檔案（`/run/mol/dev-isolation.json` 或 `/etc/mol/dev-isolation.json`），核對使用者歸屬、個人網路命名空間與 Podman 實際發布位置；單人專用虛擬機（例如個人單使用者 WSL2）以核心與管理端唯讀系統設定核對單人歸屬。

---

## 非機密設定範例

本框架不在儲存庫保存任何密鑰。啟動前請在終端設定非機密環境變數（下列路徑為本機基線，其他主機請替換為已核准的絕對路徑）：

```sh
export PODMAN_COMPOSE_PROVIDER=/usr/libexec/docker/cli-plugins/docker-compose
export WEB_PORT=5173   # 可選，預設 5173；僅發布至 127.0.0.1
```

若開發環境位於公司憑證代理後方，建置容器時可保留系統的 `NODE_EXTRA_CA_CERTS` 路徑；建置腳本僅於安裝步驟短暫掛載，不會寫入容器映像。

---

## 安裝與環境檢查

所有指令均從專案根目錄執行：

```sh
bun install --frozen-lockfile
bun run doctor
bun run --bun playwright install chromium
```

- `bun run doctor` 不會啟動任何服務。缺少 `PODMAN_COMPOSE_PROVIDER` 或無法確認個人隔離環境時，退出碼為 `2` 並說明修正方式。

---

## 基本開發啟停與互通檢查（US1）

基本啟動只會啟動 `web` 與 `api`，**不會**啟動 PostgreSQL、Redis、Socket.IO 測試服務或 LiveKit。

```sh
# 同時啟動前後端（已就緒者不重啟）
bun run dev

# 單獨啟動前端或後端
bun run dev:web
bun run dev:api

# 同時停止或單獨停止（不影響其他工作區或驗證專案）
bun run stop
bun run stop:web
bun run stop:api
```

啟動完成後：

1. 於本人本機瀏覽器（或既有已授權的私人轉送連線）開啟 `http://127.0.0.1:5173/`（若覆寫 `WEB_PORT` 則改用該連接埠）。
2. 點擊「檢查」，確認顯示「前後端互通：可用」與當次 UUID v4 檢查識別；再次點擊應產生新的檢查識別。
3. 可執行本機瀏覽器測試確認互通、10 秒截止與各終態行為：

```sh
bun run test:probe
```

### 斷線與復原流程

```sh
bun run stop:api    # 原頁點擊「檢查」或「重試」，10 秒內應顯示「連線失敗」或「逾時」
bun run dev:api     # 不重載原頁直接點擊「重試」，應恢復「前後端互通：可用」與新識別
```

---

## 獨立檢查、建置與契約一致驗證（US2）

單端開發時無須建置另一端或啟動容器，共用契約套件 `@mol/contracts` 會自動先建置：

```sh
bun run check:web       # 型別檢查 + 前端狀態機與消費端測試
bun run build:web       # 建置 @mol/contracts 與 apps/web
bun run check:api       # 型別檢查 + 後端 ProbeService 與裝飾器反射測試
bun run build:api       # 建置 @mol/contracts 與 apps/api（保留 decorator metadata）
bun run check           # 完整檢查：contracts、web、api、前後端雙向契約反例
bun run build           # 完整建置：contracts、web、api
bun run test:acceptance # 執行規格驗收測試（含 6 組受控契約反例）
```

### 契約不一致排查與修正

`bun run check` / `bun run test:acceptance` 會以六組受控反例（不修改原始檔）檢查消費端（`web`）與產生端（`api`）的缺項（缺 `checkId`）、格式（`status: "ok"`）及語意（`unavailable`／停機誤判）。若任一端報錯：

1. 確認 `packages/contracts/src/probe.ts` 為唯一契約定義並執行 `bun run --cwd packages/contracts build`。
2. 依失敗訊息中的端別（`web` / `api`）、欄位（`checkId` / `status`）與類別（`missing` / `format` / `semantic`）修正消費端或產生端實作。
3. 重跑 `bun run check` 與 `bun run test:acceptance` 確認全部通過。

---

### 常見錯誤與退出碼

- 退出碼 `0`：成功（或 `verify` 六組全數通過且完成清理、`verify:clean` 本輪剩餘資源已全數釋放）。
- 退出碼 `1`：檢查、建置、服務就緒逾時、連接埠衝突（不會自動換埠，也不會終止占用程序）；或 `verify` 完成但任一組為 `failed`（即使同時有 `unverified`）；或 `verify:clean` 仍有資源無法釋放（可重試）。
- 退出碼 `2`：先決條件缺失、輸入或設定無效、無法確認個人隔離環境（不新增或變更任何服務）；或 `verify` 中斷／清理未確認／控制資料異常／報告寫入失敗（`finishedAt: null`）；或 `verify` 完成且無失敗但有 `unverified`；或 `verify:clean` 識別無效、仍在執行、跨工作區或已完成。

---

## 私人轉送前提

`web` 僅於個人隔離環境內發布 `127.0.0.1:<WEB_PORT>`（預設 `5173`），且開發代理僅轉送 `GET /api/dev/probe` 至內網 `api:3000`（拒絕 `/verify`、`/verify/*` 及其他 `/api/*`）。
若從另一台裝置開啟本機檢查頁，須使用團隊既有、已授權且僅限本人存取的私人轉送通道；請勿為了遠端存取而改聽 `0.0.0.0` 或開啟公開連接埠。

---

## 六組相容性驗證、報告判讀與單輪清理（US3）

完整驗證每次皆建立獨立的 Podman Compose 專案與私有網路，**不對主機發布任何連接埠、不掛載 Podman/Docker 控制 socket、不使用正式資料或既有開發容器**。非機密預設設定參考 `infra/verify.env.example`；本輪臨時密鑰由控制器在記憶體產生，絕不寫入儲存庫、終端或報告。

```sh
# 單輪完整六組相容性驗證（輸出 runId、摘要與 report.json 相對路徑）
bun run verify

# 同版本同環境連續兩輪驗證（重複驗收；不得帶 VERIFY_FAULT）
bun run verify:pair

# 受控故障演練（僅單輪 verify 支援，不放行）
VERIFY_FAULT=missing-livekit bun run verify   # 省略 LiveKit → livekit 為 unverified，退出碼 2
VERIFY_FAULT=drop-join-event bun run verify   # 攔截入房通知 → livekit 為 failed，退出碼 1

# 僅重試清理本工作區因中斷或清理失敗而未完成、且已停止的指定輪次
bun run verify:clean <runId>
```

### 六組驗證項目

1. `runtime`：Bun `1.3.5` 於容器內直接執行與 `tsc` 建置後兩種模式皆正確反射並注入 NestJS `ProbeService`。
2. `connectivity`：隔離瀏覽器由 React 檢查頁呼叫內網 API；主機僅停啟本輪 API 共 3 次，每次 10 秒內偵測失敗且原頁重試取得新 UUID v4 識別。
3. `postgres`：空白測試庫執行 TypeORM 遷移、重跑零待套用、控制列提交、交易內讀回兩筆、強制回滾後外部讀為 0 筆且控制列不變。
4. `redis`：單次 `SET NX EX 2` 寫入本輪鍵、立即讀回相符值與正剩餘期限、2 至 5 秒內自然過期（不可手動刪除）。
5. `realtime`：Socket.IO `/verify` 命名空間授權連線、中斷底層傳輸後原用戶端 15 秒內自動重連並只採計重連後送達的本輪新訊息。
6. `livekit`：以限房只能訂閱（禁發布影音與資料）短效憑證由真實瀏覽器入房，30 秒內驗簽收到 `participant_joined` 並拒絕遭改動的副本。

### 報告判讀、缺資源處理與清理規則

- 報告位置：`.artifacts/compat/<runId>/report.json`（權限 `0600`）與同目錄 `summary.txt`。`summary.txt` 僅供閱讀，**最終放行唯一依據為 `report.json`**。
- 狀態語意：`passed`（通過）、`failed`（失敗：已執行但斷言不符或逾時）、`unverified`（未驗證：缺少工具、服務或憑證而未執行）。缺資源時不自動改用替身或切換執行環境，其餘獨立組仍會執行，整體 `ready` 為 `false`。
- 放行條件：單輪完成（`finishedAt != null`、`blocker == null`）且六組全為 `passed`（`ready: true`）方可進入業務開發；核准狀態（`approval`）不能替代 `passed`。框架重複驗收須由 `bun run verify:pair` 連續兩輪同 `versionId`、同 `environmentId` 全過取得，不得搜尋歷史報告替補。
- 退出碼優先序（由上而下採第一個符合）：
  1. 中斷、隔離或清理未確認、控制資料異常、報告寫入失敗 → `finishedAt: null`、`ready: false`、退出碼 `2`。
  2. 完成且任一組 `failed`（即使同時有 `unverified`）→ `ready: false`、退出碼 `1`。
  3. 完成、無 `failed` 但有 `unverified` → `ready: false`、退出碼 `2`。
  4. 完成且六組全為 `passed` → `ready: true`、退出碼 `0`。
- 限本輪清理：`bun run verify:clean <runId>` 先核對 `runId`、工作區歸屬及輪次已停止狀態，僅釋放該輪剩餘容器／網路／暫存目錄；重複執行為冪等成功（退出碼 `0`），**絕不修改原報告、改變放行判定或影響開發環境與其他輪次**。清理完成後須重新執行 `bun run verify` 取得新結果。
