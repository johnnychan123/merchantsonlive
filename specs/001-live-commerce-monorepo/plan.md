# Implementation Plan: 多商戶直播帶貨平台｜前後端 Monorepo 基礎

**Branch**: `001-live-commerce-monorepo`（Spec Kit 識別；尚未建立 Git 分支） | **Date**: 2026-12-30 | **Spec**: [spec.md](./spec.md)

## Summary

**目標**：讓新成員從一份專案啟動前後端、獨立開發及建置，並以六組可重現的證據決定
是否可以開始業務開發。這是框架計畫，不交付商城、會員、直播帶貨功能或正式部署。

**架構**：Bun 工作區管理 React 檢查頁、NestJS 模組化單體與共用契約。
基本啟動僅用 web、api；測試資料庫、短期資料、即時訊息和自架直播服務只在完整驗證
載入。Podman 開發環境及每一輪驗證使用不同專案與網路，禁止混用資料或結果。

**全域限制**：前後端互通只代表當次檢查，10 秒截止。只供本人本機或既有授權私人連線使用。
一輪完成且六組全過即可開展業務；框架交付另須同版本、同環境連續兩輪完成且全過。不得以其他執行環境、
預製通知或前次通過結果補足證據。

## Technical Context

**Language/Version**: TypeScript 5.9（strict）、Bun 1.3.5；根目錄統一工作區與鎖檔。

**Primary Dependencies**: React 19、Vite 7、NestJS 12、`@nestjs/typeorm` 12、`reflect-metadata`、Zod 4、
TypeORM 1、`pg`、`redis`、Socket.IO 4、LiveKit Server 1.x 及 JS SDK 2.x。
版本為初始驗證基線；實作時記錄確切套件版本與容器映像摘要，禁止以浮動標籤作為驗收紀錄。

**Storage**: PostgreSQL 19、Redis 7 僅供隔離驗證；互通檢查只用頁面記憶體，
報告保存在私人 `.artifacts/compat/`，不納入版本控制。

**Testing**: `bun test`、TypeScript 型別檢查、Playwright Chromium、實際容器整合測試。
P1、P2 使用根鎖檔指定的 Playwright 在個人開發環境安裝匹配的 Chromium。
P3 才使用匹配該版本的驗證映像，測試瀏覽器、API、通知接收端與 LiveKit 共用本輪私有網路。

**Target Platform**: 個人隔離 Linux 開發環境、rootless Podman 4.9.3、專案明確指定的
Compose 提供者（本機 Docker Compose v5.0.0）。遠端沿用已授權的私人連線。

**Project Type**: 單一儲存庫的前後端 Web 應用、共用工作區套件及驗證工具。

**Performance Goals**: 10 秒互通期限、3 次斷線復原無誤判、6 個契約反例全數檢出；
啟動與各項整合的測試期限見[驗證契約](./contracts/verification.md)，不作正式平台效能承諾。

**Constraints**: 不啟動外部相依服務也能完成基本互通。工具驗證、伺服器輸入檢查、
資料隔離及密鑰不外洩為必要條件。實際入房不發布影音。無法實測時不得標示通過。

**Scale/Scope**: 兩名新成員分別驗收，單一工作區一次一輪、每輪六組。
不驗收直播容量、公開網路或正式交易；[研究決策](./research.md)已界定各項相容性風險。

## Constitution Check

依[章程 v1.0.0](../../.specify/memory/constitution.md)進行研究前及設計後審查。
下列為設計合規判定，不表示相容性驗證已執行。

| 原則或門檻 | Phase 0 前 | Phase 1 後 |
| --- | --- | --- |
| I. 商戶資料隔離與最小權限 | 不接觸商戶資料；限制開發存取 | 符合：單人環境、只發布回環 web、本輪隔離、私有報告；跨店權限留待商戶規格 |
| II. 會員身分與登入方式分離 | 不建立會員與登入入口 | 不涉及會員身分；測試身分只屬本輪，簽發密鑰不進前端 |
| III. 單店結帳與庫存一致性 | 不建立交易業務；先驗證回滾 | 符合適用部分：遷移、控制列與交易外查詢驗證；非訂單並發驗收 |
| IV. 直播狀態與影音分離 | 限房、僅訂閱、實際入房 | 符合適用部分：原始通知驗證、比對、去重、拒絕改動副本；不模擬主播及媒體成效 |
| V. 端到端實測 | 框架只驗證真實互通與相容性 | 符合：瀏覽器、隔離服務、兩次重跑及未驗證狀態；首版跨裝置與容量驗收仍未完成 |
| 技術與開發門檻 | 遵循指定工作區、Bun 與 Podman，不引入替代執行環境 | 設計符合：六組均有判定及證據，未獲批准不得換環境；業務開發仍須等待實測 |

**結果**：研究前與設計後均無需修章或例外。合併時須附受影響的驗收證據。
本階段不建立遠端資源，不將實驗環境視為正式環境。

## Project Structure

### Documentation (this feature)

```text
specs/001-live-commerce-monorepo/
├── spec.md
├── checklists/requirements.md
├── plan.md
├── research.md
├── data-model.md
├── contracts/
│   ├── probe.openapi.yaml
│   └── verification.md
└── quickstart.md
```

### Source Code (repository root)

以下是後續實作的目標結構，不是已存在的程式碼。

```text
package.json, bun.lock, tsconfig.base.json, .gitignore, .containerignore, README.md
apps/
├── web/
│   ├── package.json, tsconfig.json, vite.config.ts, index.html
│   └── src/{main.tsx,ProbePage.tsx,probe.ts}
└── api/
    ├── package.json, tsconfig.json
    └── src/
        ├── main.ts, app.module.ts
        ├── probe/{probe.controller.ts,probe.service.ts}
        └── verification/
            ├── main.ts, verification.module.ts
            ├── postgres.ts, redis.ts, realtime.gateway.ts, livekit.ts
            └── migrations/1700000000000-CreateProbeRecords.ts
packages/contracts/
├── package.json, tsconfig.json
└── src/{index.ts,probe.ts}
infra/
├── Containerfile, compose.dev.yaml, compose.verify.yaml
└── verify.env.example, livekit.yaml.template
scripts/
├── workspace.ts, doctor.ts, compose.ts
└── verify/{run.ts,groups.ts,report.ts,pair.ts,clean.ts,version.ts,runtime.ts}
tests/
├── contract/{probe.test.ts,report.test.ts}
├── browser/{probe.spec.ts,livekit.spec.ts}
└── integration/{lifecycle.test.ts,workspace.test.ts,runtime.test.ts,services.test.ts,verification.test.ts}
```

**Structure Decision**：根目錄腳本負責工具與生命週期，容器只執行選定工作區。
`packages/contracts` 以執行期結構推導 TypeScript 型別，不引用任一應用。
NestJS 的一般入口不匯入驗證模組，避免基本啟動時要求資料或直播設定。
驗證專用入口使用相同的 NestJS 核心設定；只有控制器能管理本輪容器，
不將主機 Podman socket 掛入容器。`tests/` 放跨端驗收，各端單元測試與受測檔並置。

## Phase 0：研究結論

已將工具選型、執行環境、裝飾器與遷移、重連、入房通知及報告判定整理於
[research.md](./research.md)。本機可辨識提供者，仍需實際證明容器內相容性。
依賴或測試資源缺失時保留未驗證結果；若發現不相容，列出重現方式、替代方案及核准狀態。

## Phase 1：設計與驗收順序

| 交付單元 | 邊界與產出 | 驗收 |
| --- | --- | --- |
| P1 最小互通 | 根設定、`infra/compose.dev.yaml`、開發指令、共用契約、API 與檢查頁；附新成員操作說明 | FR-001 至 FR-004；SC-001、SC-002、SC-006 |
| P2 分開開發與一致性 | 工作區單端及整體檢查、建置、契約正反例與結構比對；不依賴完整驗證服務 | FR-005、FR-006；SC-003 |
| P3 相容性證據 | 驗證專案、六組執行與隔離清理、報告、重跑判定及交付驗收 | FR-007 至 FR-010；SC-004、SC-005，重用 SC-002 |

1. **先證明互通**：從[互通契約](./contracts/probe.openapi.yaml)建立共用 schema 和兩端測試。
   啟動前依[驗證契約](./contracts/verification.md)核對使用者及實際發布位置，不能確認本人專用時拒絕啟動。
   依[狀態模型](./data-model.md)先證明舊回覆、無效格式和逾時不被接受，再接上實際瀏覽器。
   API 停止時代理明確回覆 502，不能回傳開發頁或保留舊成功狀態。
2. **再證明兩端可獨立改動**：先建置契約；前端以 Vite 建置，後端以 TypeScript 編譯保留
   中繼資料、Bun 執行輸出。每項檢查分開回報，確認負例確實能使對應檢查失敗。
3. **最後產生可追溯的實測證據**：先備妥驗證依賴與映像，再撰寫整合案例及測試遷移。
   控制器先建立本輪六組未驗證快照及測試網路；
   逐組準備相依資源，執行[驗證契約](./contracts/verification.md)，即時保存結果。
   先做 API 停啟測試，再於驗證入口、接收端及本輪密鑰就緒後執行真實入房案例。
   核對控制資料、移除本輪資源後再封存判定；不能確認隔離、控制資料或清理安全時，
   依[資料模型](./data-model.md)保留未完成快照，不得放行。交付時依 SC-001 核對首次操作證據的版本與說明。

完整操作與預期結果見 [quickstart.md](./quickstart.md)。下一階段以 `/speckit-tasks`
拆分測試與實作工作，本計畫不產生任務清單。
