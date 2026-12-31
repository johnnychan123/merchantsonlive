# Phase 0：前後端 Monorepo 技術決策

日期：2026-12-30。依據 [規格](./spec.md)、[章程](../../.specify/memory/constitution.md)
及[首版計畫](../../live-commerce-plan.md)。以下是設計選擇，不是六組相容性實測結果。

## 1. 同一版本，分開執行

**決策**：使用 Bun 1.3.5、TypeScript 5.9、React 19、Vite 7、NestJS 12 作為首輪驗證基線。
根工作區納入 `apps/*` 與 `packages/*`，各端以 `workspace:*` 依賴 `@mol/contracts`。
根目錄單一 `bun.lock`，建立時鎖定確切套件版本，後續使用 `bun install --frozen-lockfile`。
本機與容器核對同一 Bun 版本；Vite 以 `bun run --bun vite` 啟動，避免依工具的
Node shebang 選到另一執行環境。型別檢查獨立於轉譯。

**理由**：單一儲存庫不代表兩端必須同時運作。共用契約先建置後可單獨檢查任一端；
執行時仍須驗證外部輸入。套件主版本是候選基線，不代表已證明相容。

**替代方案**：兩個儲存庫需協調發版；額外工作區排程器無助於目前三個套件。
不以成功安裝依賴取代建置與執行驗證。

參考：[Bun workspaces](https://bun.com/docs/pm/workspaces)、
[Bun 與 Vite](https://bun.com/guides/ecosystem/vite)、[Bun runtime](https://bun.com/docs/runtime)。

## 2. 重現環境與限制存取

**決策**：Linux rootless Podman；開發與驗證使用不同 Compose 專案。開發僅啟動指定的
`web`、`api`，不設兩者互相啟動的依賴。只將 web 發布到主機 `127.0.0.1`；
瀏覽器使用同源路徑，由 Vite 在容器網路轉送指定檢查路徑。固定連接埠、嚴格主機名、
不開放任意來源。API、資料服務及驗證環境均不發布主機連接埠。

**理由**：本機唯讀查得 Bun 1.3.5、Podman 4.9.3（rootless），明確指定
`PODMAN_COMPOSE_PROVIDER=/usr/libexec/docker/cli-plugins/docker-compose` 後，
`podman compose version` 回報 Docker Compose v5.0.0。這是 Podman 的外部 Compose
提供者，不代表使用 Docker 引擎。其他環境由本人指定提供者絕對路徑，核對實際版本、
Podman 使用者 socket 及本次容器歸屬，不依 PATH 猜測。未驗證容器能否完整運作。

**替代方案**：對外監聽或任意 CORS 不符 FR-004。僅綁回環不等於使用者認證；
共用主機須依[驗證契約](./contracts/verification.md)核對管理端提供的單人歸屬與
實際發布位置；若僅容器內隔離、主機發布位置仍共用，或無法確認，則拒絕啟動。
遠端只經既有的個人授權轉送，不新增隧道服務。

參考：[Podman Compose](https://docs.podman.io/en/latest/markdown/podman-compose.1.html)、
[Vite server options](https://vite.dev/config/server-options)。

## 3. 真正驗證後端與資料一致性

**決策**：NestJS 入口先載入 `reflect-metadata`，開啟 `experimentalDecorators`、
`emitDecoratorMetadata`，注入類別用值匯入。以 Bun 直接啟動 TypeScript 及執行建置後
的 JavaScript，各測一次反射出的建構參數與實際注入回覆。用 TypeORM 1（含 `@nestjs/typeorm` 12）、`pg`、
PostgreSQL 19，關閉 `synchronize`。驗證程式用 `DataSource.runMigrations()` 套用明列的
測試遷移，交易內只用回呼提供的管理器，從交易外另讀回結果。

**理由**：手動建立服務或只看 HTTP 200 均可能漏掉中繼資料問題。先確認寫入可讀，再故意
中斷第二筆交易並檢查兩筆寫入皆不存在，排除「從沒寫入」的假陽性。

**替代方案**：不以顯式注入覆蓋中繼資料缺失、不以自動同步代替遷移；
不用預設其他執行環境的遷移 CLI。若不相容，保留可重現案例與替代方案，未核准不切換。

參考：[NestJS 常見錯誤](https://docs.nestjs.com/faq/common-errors)、
[TypeORM 遷移](https://typeorm.io/docs/migrations/setup/)、
[交易](https://typeorm.io/docs/transactions/)。

## 4. 短期資料與重連

**決策**：Redis 7 使用 `redis` 用戶端，單次 `SET` 同時指定 `NX`、`EX 2`，
立即讀回後確認自然過期。Socket.IO 4 兩端使用相同協定版本，測試期間中斷底層傳輸，
由原用戶端自動重連，再交換新識別的訊息。

**理由**：單純連線不能證明過期或重連。以本次識別區分舊資料與新事件，避免跨次誤判。

**替代方案**：手動刪鍵、主動呼叫 `disconnect()` 後新建用戶端或重播舊訊息，
都不能證明指定行為。僅使用隔離的測試服務，不清空共用資料。

參考：[Redis SET](https://redis.io/docs/latest/commands/set/)、
[Socket.IO Client API](https://socket.io/docs/v4/client-api/)。

## 5. 實際入房，不發布影音

**決策**：自架 LiveKit 1.x、`livekit-server-sdk` 2.x 與 `livekit-client` 2.x。
驗證瀏覽器、LiveKit、接收端置於同一私有容器網路，使用網路內可達的 ICE 位址與媒體埠，
停用外部 IP 探測。接收端先就緒，再由後端簽發限房、只能訂閱的 60 秒憑證。
瀏覽器使用 `Room.connect()`，等待實際的 `participant_joined`。
接收端先保留原始內容與授權標頭，經官方 `WebhookReceiver.receive` 驗證後才比對房間及身分。

**理由**：建立訊號連線不等於媒體連線已進入活動狀態；即使不發布影音，也需要可達的
媒體路徑。通知可能重送或未送達，須按事件識別去重，設定等待上限。驗證用短效入房憑證
只在受控瀏覽器記憶體短暫使用，簽發密鑰不得進入瀏覽器。

**替代方案**：預製樣本無法證明實際投遞；只用自行簽發憑證的 CLI 無法證明後端發證可用。
本次不將測試入房視為影音播放、TURN 或容量驗收。

參考：[LiveKit 連線](https://docs.livekit.io/intro/basics/connect/)、
[權限](https://docs.livekit.io/frontends/reference/tokens-grants/)、
[Webhook](https://docs.livekit.io/intro/basics/rooms-participants-tracks/webhooks-events/)、
[連接埠](https://docs.livekit.io/transport/self-hosting/ports-firewall/)。

## 6. 結果可信度與重複驗收

**決策**：互通檢查採瀏覽器產生的單次識別與 10 秒期限；每輪相容性驗證另有獨立識別、
隔離資源和不可混用的六組證據。沒有 Git 時以輸入內容摘要識別專案版本。
同一份報告生成機器可讀結果與繁體中文摘要。清理與控制資料均確認後才可完成單輪判定，
連續兩次同版本同環境全數通過才證明框架可重複驗收。

**理由**：規格的四項澄清分別限制啟動依賴、判定次數、實際直播證據及存取對象；
以不同層次驗收能定位失敗，不把互通或模擬結果冒充完整驗收。

**替代方案**：不以分支名代表專案版本，不合併歷次最佳結果，不保存原始請求、憑證或環境變數。
