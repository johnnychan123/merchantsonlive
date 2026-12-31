# Phase 1：框架驗收指南

這是**實作完成後**的驗收流程。本次規劃不提供應用程式、根目錄腳本或相容性報告。
以下指令均從專案根目錄執行。指令及退出碼見[驗證契約](./contracts/verification.md)。

## 1. 準備個人開發環境

使用個人隔離的 Linux 工作階段、Bun 1.3.5、rootless Podman 4.9.3、
可用的使用者 Podman socket、Docker Compose 外部提供者、瀏覽器及套件與映像下載權限。
先取得管理端提供的個人隔離環境與唯讀歸屬資料。依[驗證契約](./contracts/verification.md)
核對目前使用者、網路邊界及 Podman 實際發布位置，不能只靠回環位址隔離其他本機使用者。
下列提供者為本機基線；不同主機改用本人已核准的絕對路徑。

```sh
bun --version
podman --version
podman info --format '{{.Host.Security.Rootless}}'
export PODMAN_COMPOSE_PROVIDER=/usr/libexec/docker/cli-plugins/docker-compose
podman compose version
bun install --frozen-lockfile
bun run doctor
bun run --bun playwright install chromium
```

預期 rootless 為 `true`，本機提供者版本為 v5.0.0。`doctor` 顯示實際提供者與環境，
不需要資料庫或直播憑證。缺少提供者設定須列出設定名稱與修正方式，不得靜默替換。
使用鎖檔中的 Playwright 安裝本機 Chromium，不需要第 4 節的驗證映像。
在受控的隔離證據缺失、歸屬不符及發布位置共用案例中，`doctor`、`dev`、`dev:web`、
`dev:api` 均應在啟動前退出 2，列出缺少的條件，不新增或變更服務。

## 2. 最小啟動與復原（SC-001、SC-002、SC-006）

兩名首次使用者各以乾淨工作區獨立操作，不修改原始檔，不啟動資料或直播服務。
每份紀錄須列明匿名參與者代號、首次使用聲明、受測專案版本、操作說明摘要、每步結果及是否
需要協助。交付時只在版本與說明均相符、兩份紀錄完整時沿用；否則安排另外兩名首次使用者。
原參與者重跑僅作回歸；無法取得首次驗收證據時，SC-001 保持未完成。

```sh
bun run dev
bun run test:probe
```

`test:probe` 使用本機 Chromium 對已啟動的開發頁執行互通及受控時鐘案例，不得觸發完整驗證。
開啟 `http://127.0.0.1:5173/`，按「檢查」，核對「前後端互通：可用」與本次識別。
再按一次應取得新識別，不顯示業務開發許可。於已授權的私人轉送瀏覽器重做一次。
在獲准的共用主機驗收環境，由另一個本機測試帳號及另一台裝置分別直接存取檢查頁及
後端互通入口各一次，不得為驗收而開放監聽。記錄本人兩種成功方式與其他來源 0/4 成功。
若缺少測試帳號或裝置，SC-006 保持未完成。

```sh
bun run stop:api
```

保留原頁重試，10 秒內應見連線失敗或逾時，而非上次成功。再執行：

```sh
bun run dev:api
```

原頁重試必須成功且識別不同。合計執行上述停止、檢查、恢復、重試 **3 次**。
接著驗收只停前端、共同停止、再次啟動及設定錯誤：

```sh
bun run stop:web
bun run dev:web
bun run stop
bun run dev
bun run stop
env -u PODMAN_COMPOSE_PROVIDER bun run doctor
```

只停前端時 API 應保持原實例；兩次共同啟動均可互通。最後一行預期退出 2，
只提示提供者設定。用隔離測試占用指定的前端連接埠時，啟動須拒絕衝突，
不自動改埠、不停止占用者。兩位使用者分別保留步驟、結果及是否需要協助的紀錄。

## 3. US2 單端與整體驗收（SC-002、SC-003）

```sh
bun run check:web && bun run build:web
bun run check:api && bun run build:api
bun run check && bun run build
bun run test:acceptance
```

單端模式不得啟動另一端。整體結果應分列共用契約與兩端。驗收測試預期：

- 逐一辨認[六個契約反例](./contracts/verification.md)，再驗證正確樣本。
  不接受未知值、錯誤識別或延遲的舊回覆；單一失敗必須使整體檢查失敗。
- 檢查頁涵蓋檢查中、可用、不可用、連線失敗、回覆無效與逾時。模擬時鐘在
  9,999 毫秒仍等待、10,000 毫秒逾時。測試啟動衝突後原服務仍在。

## 4. US3 報告判讀與六組實測（SC-004、SC-005）

完成 T046 後執行 `bun run test:acceptance`。維護者獨立閱讀三份標示為樣本的報告：
六組通過、含失敗、含未驗證。應依序判定可開始、不可開始、不可開始，且能指出每個
受阻項目。樣本不列入正式證據。

確認可建立隔離網路、短期儲存及測試容器。驗證控制器按 `infra/verify.env.example`
的非機密設定建立本輪測試服務，產生一次性測試密鑰並只注入所需的服務端。
不得使用正式資料、正式密鑰或共用資料庫。準備好實際的測試用 LiveKit、可達的媒體路徑、
通知接收端和具 Chromium 的驗證映像；不需要攝影機、麥克風或公開直播。

```sh
bun run verify
```

核對終端列出的本輪 `report.json` 及 `summary.txt`，逐列對照[證據表](./contracts/verification.md)
和[報告欄位](./data-model.md)。正常情況須有六個通過項目、`ready: true` 和退出碼 0。
尤其需有本輪實際入房、通知驗證和拒絕改動副本的證據。**單輪完成且六組全通過即可開始業務開發。**

```sh
bun test tests/integration/verification.test.ts
```

在測試替身中模擬六組觀測通過但清理無法確認。測試本身應通過，受測的 `verify` 應退出 2，
保留六組觀測、`finishedAt: null`、`ready: false`，並在 `blocker` 記錄受阻原因；`verify:pair` 不得採計。
此案例不實際遺留資源，也不作為六組通過證據。

以驗證專用的故障模式重跑；只作用於新建的隔離專案，不修改既有服務。

```sh
VERIFY_FAULT=missing-livekit bun run verify
VERIFY_FAULT=drop-join-event bun run verify
```

第一輪不提供直播服務，預期 `livekit` 未驗證、其餘正常時退出 2。第二輪完成入房但
不將本次入房通知交給判定器，預期等待上限後 `livekit` 失敗、退出 1。
兩輪皆須有獨立報告、`ready: false`、原因及重現步驟，不能沿用前次結果。
確認不相容時提交替代方案與核准狀態，未核准不切換執行環境。

```sh
bun run verify:pair
```

交付時須檢視本次連續兩輪的不同識別、相同版本及環境，以及各自完整的六組證據。
確認預置控制資料變動 0 筆，終端、檢查頁和報告出現測試密鑰 0 次。

若因中斷或清理失敗而未完成，確認該輪已停止執行，再以原 `runId` 執行
`bun run verify:clean <runId>`。重試前須重新核對歸屬；清理成功後以相同識別再執行一次，
預期仍退出 0，原報告、放行判定與其他輪次均不變。須重新執行 `bun run verify` 才能取得新結果。
缺少必要資源時保留未驗證紀錄，不能以樣本代替實測。
