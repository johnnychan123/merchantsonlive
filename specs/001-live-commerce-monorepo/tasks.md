---
description: "多商戶直播帶貨平台首版前後端 Monorepo 基礎實作與驗收任務"
---

# Tasks: 多商戶直播帶貨平台｜前後端 Monorepo 基礎

**Input**: `specs/001-live-commerce-monorepo/`

**Prerequisites**: [規格與澄清](./spec.md)、[實作計畫](./plan.md)、[研究](./research.md)、
[資料模型](./data-model.md)、[互通契約](./contracts/probe.openapi.yaml)、
[驗證契約](./contracts/verification.md)、[驗收指南](./quickstart.md)、[章程](../../.specify/memory/constitution.md)。

**Tests**：各故事先建立規格要求的驗收案例，確認未實作的行為使可執行案例失敗，再實作及重跑。
需完整環境的案例先寫斷言，在整合前置就緒後才實測。環境未備妥不是預期失敗，模擬結果不得當成六組實測證據。

## Format: `[ID] [P?] [Story] Description`

`[P]` 只表示可與文末同一批任務平行，不可略過前置工作。`[US1]` 至 `[US3]` 對應規格的三個故事。

## Path Conventions

程式與測試路徑相對於專案根目錄。文件引用相對於本檔；`data-model.md` 的 `Entity.field`
指向同名實體的欄位表或定義段落，`probe_records` 見「隔離及生命週期」。

## Phase 1: Setup (Shared Infrastructure)

**目的**：在現有工作區建立可重現的 Bun 工作區，不建立遠端資源或業務模組。

- [X] T001 在 `package.json` 與 `tsconfig.base.json` 設定私人 Bun 1.3.5 工作區、`apps/*`、`packages/*`、TypeScript 5.9 strict 及根層測試工具，鎖定 `@playwright/test` 並提供 `test:probe` 執行 `tests/browser/probe.spec.ts`。
- [X] T002 [P] 在 `packages/contracts/package.json`、`packages/contracts/tsconfig.json` 設定 `@mol/contracts`、Zod 4、型別輸出與套件匯出；禁止依賴應用端。
- [X] T003 [P] 在 `apps/web/package.json`、`apps/web/tsconfig.json` 設定 React 19、Vite 7、JSX、瀏覽器型別及 `workspace:*` 契約依賴。
- [X] T004 [P] 在 `apps/api/package.json`、`apps/api/tsconfig.json` 設定 NestJS 11、`reflect-metadata`、裝飾器與中繼資料輸出、`workspace:*` 契約依賴和 Bun 可執行的編譯目標。

## Phase 2: Foundational (Blocking Prerequisites)

**目的**：完成共同的安裝、檢查及容器基線後才能進入故事。不得將驗證服務設為共同前提。

- [X] T005 在根目錄執行 `bun install` 產生 `bun.lock`，以 `bun install --frozen-lockfile` 驗證三個工作區及唯一鎖檔；以 `bun run --bun playwright install chromium` 安裝匹配的本機瀏覽器，確認可啟動及關閉，不依賴 P3 映像。
- [X] T006 [P] 在 `.gitignore`、`.containerignore` 排除私人環境設定、密鑰、`.artifacts/`、相依套件、建置與測試輸出，保留非機密範例及鎖檔。
- [X] T007 [P] 在 `scripts/doctor.ts` 與 `package.json` 實作 `bun run doctor`，依 `contracts/verification.md` 核對 Bun、rootless Podman、使用者 socket、指定提供者絕對路徑與實際版本；比對管理端唯讀的使用者歸屬、隔離環境與實際發布位置，無法證明本人專用時退出 2 並說明修正方式。
- [X] T008 建立 `infra/Containerfile` 共用建置層，以固定 Bun 基線及凍結鎖檔安裝工作區；驗證容器與主機版本一致、可只建置共用層且映像不含私人設定。

**Checkpoint**：重跑安裝不改鎖檔；`doctor` 不啟動服務，缺必要設定時退出 2。

## Phase 3: User Story 1 - 從一份專案啟動前後端並確認互通 (Priority: P1) MVP

**Goal**：新成員可從根目錄共同或分別啟停兩端，從繁體中文頁面確認本次回覆。涵蓋 FR-001、FR-002、FR-003、FR-004。

**Independent Test**：只需基本環境。兩名新成員各自完成啟停；後端斷線與復原 3 次，
原頁可重試且不誤報。驗收本人本機與既有授權私人連線，其他本機使用者及其他裝置不得直接存取。

### Tests for User Story 1

- [X] T009 [P] [US1] 在 `tests/contract/probe.test.ts` 依 `contracts/probe.openapi.yaml` 建立 200、400、502 契約案例，涵蓋識別回送、重複及無效查詢、不可用回覆、禁止快取及錯誤不回顯。
- [X] T010 [P] [US1] 在 `tests/browser/probe.spec.ts` 建立真實互通及受控時鐘案例，驗證初始、等待、各終態、9,999/10,000 毫秒邊界、回覆識別不符、晚到回覆、原頁重試與可朗讀文字。
- [X] T011 [P] [US1] 在 `tests/integration/lifecycle.test.ts` 覆蓋共同與單端啟停、重入、無外部服務、衝突不換埠與設定錯誤不洩密；驗證個人環境可用，證據缺失、歸屬不符或僅回環而發布位置共用時 `doctor` 和所有 `dev` 變體均退出 2，既有服務不變且無新增服務。

### Implementation for User Story 1

- [X] T012 [US1] 在 `packages/contracts/src/probe.ts` 實作查詢與回覆的執行期 schema 並衍生型別，從 `packages/contracts/src/index.ts` 匯出；依 `data-model.md` 的 `ProbeAttempt.checkId`、`ProbeAttempt.status` 與 `contracts/probe.openapi.yaml` 核對產物。
- [X] T013 [P] [US1] 在 `apps/api/src/probe/probe.service.ts` 實作可注入的回覆服務，依 `data-model.md` 的 `ProbeAttempt.checkId`、`ProbeAttempt.status` 產生本次結果，區分正常與停止受理，不載入驗證服務。
- [X] T014 [P] [US1] 在 `apps/web/src/probe.ts` 依 `data-model.md` 的 `ProbeAttempt.checkId`、`ProbeAttempt.startedAt`、`ProbeAttempt.deadline`、`ProbeAttempt.status`、`ProbeAttempt.state`、`ProbeAttempt.reason` 實作請求、回覆解析、截止判定、舊請求淘汰及重試狀態轉換。
- [X] T015 [P] [US1] 在 `infra/compose.dev.yaml` 與 `infra/Containerfile` 加入獨立 web、api 目標及各自就緒檢查；只發布 web 至主機回環位址，依契約處理 `WEB_PORT`，不自動拉起另一端或資料服務。
- [X] T016 [P] [US1] 在 `apps/api/src/main.ts`、`apps/api/src/app.module.ts`、`apps/api/src/probe/probe.controller.ts` 載入反射支援、用類別值注入 T013，實作 `GET /api/dev/probe` 查詢驗證、回覆及標頭，普通入口不匯入驗證模組。
- [X] T017 [P] [US1] 在 `apps/web/index.html`、`apps/web/src/main.tsx`、`apps/web/src/ProbePage.tsx` 接上 T014，依 `data-model.md` 的 `ProbeAttempt.state`、`ProbeAttempt.reason` 顯示可朗讀的繁體中文狀態、識別及重試操作，不顯示業務開發許可。
- [X] T018 [P] [US1] 在 `apps/web/vite.config.ts` 限制主機名、來源和固定埠，只轉送契約指定的同源 GET 路徑至 `api:3000`，後端離線時回傳 502，驗證 API 重啟後能重新連線。
- [X] T019 [US1] 在 `scripts/compose.ts`、`scripts/workspace.ts` 與 `package.json` 串接 `dev`、`stop` 及各自 `:web`、`:api` 變體；所有啟動先執行 T007 隔離檢查，停止只處理歸屬明確的本人服務；核對就緒期限、衝突、重入及退出碼。
- [X] T020 [US1] 在 `README.md` 寫入先決條件、非機密設定範例及啟停復原流程；用本機 Chromium 執行 `bun run test:probe` 並重跑 T009–T011，依 `specs/001-live-commerce-monorepo/quickstart.md` 第 1–2 節在 `.artifacts/acceptance/us1.txt` 分別記錄兩位首次使用者、受測版本與操作說明、SC-006 本人及跨帳號與裝置結果。

**Checkpoint**：SC-001、SC-002、SC-006 可獨立驗收；可展示最小框架，不代表六組全過。

## Phase 4: User Story 2 - 分開開發並及早發現前後端不一致 (Priority: P2)

**Goal**：前後端可單獨檢查與建置，整體檢查能定位不相容的端別、欄位與錯誤類別。涵蓋 FR-005、FR-006。

**Independent Test**：關閉所有開發服務，在沒有另一端建置產物時分別檢查及建置，再驗收整體流程；
雙端各 3 個契約反例均應被正確識別，換回正確樣本後通過。

### Tests for User Story 2

- [X] T021 [P] [US2] 擴充 `tests/contract/probe.test.ts`，依 `contracts/verification.md` 的六個反例對實際消費端與產生端建立缺項、格式及語意檢查，驗證修正樣本及 OpenAPI 與共用 schema 一致，禁止改寫應用原始檔。
- [X] T022 [P] [US2] 在 `tests/integration/workspace.test.ts` 驗證乾淨環境中單端不建置或啟動另一端、共用契約先建置、整體逐項列結果及任一必要檢查或建置失敗時的退出碼。

### Implementation for User Story 2

- [X] T023 [P] [US2] 在 `apps/web/package.json`、`apps/web/src/probe.test.ts` 建立前端型別、單元與消費端契約檢查及 Bun 驅動的 Vite 建置，使用 T021 的正反例核對狀態解讀。
- [X] T024 [P] [US2] 在 `apps/api/package.json`、`apps/api/src/probe/probe.service.test.ts` 建立後端型別、單元與產生端契約檢查，以 TypeScript 建置保留中繼資料，確認 Bun 可載入輸出。
- [X] T025 [P] [US2] 在 `packages/contracts/package.json`、`packages/contracts/src/probe.test.ts` 提供可單獨執行的共用型別、schema 檢查及建置，驗證兩端使用同一套件匯出。
- [X] T026 [US2] 在 `scripts/workspace.ts`、`package.json` 接上 `check`、`build` 及各自 `:web`、`:api` 變體，依契約順序執行並彙整錯誤；整體 `check` 執行一致性檢查，`test:acceptance` 先納入檢查頁與六個反例。
- [X] T027 [US2] 依 `specs/001-live-commerce-monorepo/quickstart.md` 第 3 節重跑 T021–T022 和單端、整體模式，核對 SC-003 及六例診斷，將操作與修正方式補入 `README.md`。

**Checkpoint**：不需要 P3 的資料或直播環境即可驗收。報告樣本判讀在 P3 加入。

## Phase 5: User Story 3 - 依相容性證據決定能否開始業務開發 (Priority: P3)

**Goal**：以本輪真實證據產生六組報告，分辨失敗與尚未驗證，另判斷重跑能力。涵蓋 FR-007、FR-008、FR-009、FR-010。

**Independent Test**：使用隔離測試資料執行 `verify`、兩個故障模式及 `verify:pair`。
維護者能獨立判讀三種報告；無需真實會員、商戶、訂單或公開直播。

### User Story 3 前置環境

- [X] T028 [US3] 在 `apps/api/package.json`、`package.json`、`bun.lock`、`infra/Containerfile` 加入 TypeORM、`pg`、Redis、Socket.IO、LiveKit 測試所需依賴與匹配根層 Playwright 的 Chromium 驗證映像，更新鎖檔並確認凍結安裝、匯入與瀏覽器啟動成功，記錄版本及映像摘要，不改基本入口服務。

### Tests for User Story 3

- [X] T029 [P] [US3] 在 `tests/integration/runtime.test.ts` 驗證 Bun 在容器內直接與建置後兩種啟動的反射與注入，並定義瀏覽器和主機協調本輪 API 三次停啟的觀測斷言。
- [X] T030 [P] [US3] 在 `tests/integration/services.test.ts` 依 `contracts/verification.md` 建立空白庫遷移、控制列、回滾、自然過期、原客戶端意外斷線重連、跨輪訊息拒絕案例。
- [X] T031 [P] [US3] 在 `tests/browser/livekit.spec.ts` 定義真實限房入房及通知案例，驗收本次事件、重送去重、錯房或身分不符不計入、缺授權及改動副本被拒、通知逾時，不發布影音。此步只建立案例，首次實測在整合階段進行。
- [X] T032 [P] [US3] 在 `tests/integration/verification.test.ts` 覆蓋並行要求、中斷、控制資料、密鑰遮蔽、寫入失敗及兩種 `VERIFY_FAULT` 模式；模擬六組皆通過但清理未確認，驗證保留觀測、退出 2 且 `verify:pair` 不採計。依 `contracts/verification.md` 驗收中斷或清理失敗後重試、重複清理成功、執行中或跨工作區拒絕、原報告與其他輪次不變。
- [X] T033 [P] [US3] 在 `tests/contract/report.test.ts` 建立通過、失敗、未驗證樣本，涵蓋缺組、跨輪證據、未完成快照、缺失重現資訊、核准不能替代通過、版本或環境不一致；依 `contracts/verification.md` 檢查退出碼優先序與受阻摘要。

### Implementation for User Story 3

- [X] T034 [P] [US3] 在 `scripts/verify/version.ts` 依 `data-model.md` 的 `ProjectVersion.versionId`、`ProjectVersion.revision`、`ProjectVersion.environmentId` 建立可重現的輸入與環境快照；驗證非 Git 工作區、產物排除及設定變更。
- [X] T035 [P] [US3] 在 `apps/api/src/verification/migrations/1700000000000-CreateProbeRecords.ts` 依 `data-model.md` 的 `probe_records.runId`、`probe_records.sequence`、`probe_records.value` 建立隔離測試遷移，確保無自動同步與正式資料依賴。
- [X] T036 [P] [US3] 在 `scripts/verify/report.ts` 依 `data-model.md` 的 `VerificationRun.runId`、`VerificationRun.versionId`、`VerificationRun.revision`、`VerificationRun.environmentId`、`VerificationRun.environment`、`VerificationRun.startedAt`、`VerificationRun.finishedAt`、`VerificationRun.blocker`、`VerificationRun.groups`、`VerificationRun.ready` 實作報告結構、初始化、受阻及完成判定。
- [X] T037 [US3] 在 `scripts/verify/report.ts` 依 `data-model.md` 的 `GroupResult.status`、`GroupResult.expected`、`GroupResult.actual`、`GroupResult.evidence`、`GroupResult.reason`、`GroupResult.reproduce`、`GroupResult.alternatives`、`GroupResult.approval` 實作各組結果驗證、證據歸屬、私人原子快照與封存；從同一份結果產生 `summary.txt` 後才發布最終 `report.json`。
- [X] T038 [US3] 在 `infra/compose.verify.yaml`、`infra/verify.env.example`、`infra/livekit.yaml.template` 配置每輪私有網路、短期儲存、資料服務、測試瀏覽器與 LiveKit 可達的 ICE 位址及通知目的地，不對主機發布埠或掛載控制 socket。
- [X] T039 [P] [US3] 在 `apps/api/src/verification/postgres.ts` 完成 `postgres` 組：執行 T035 遷移與重跑，使用交易管理器驗證提交、交易內讀取和刻意回滾，從交易外比對控制列與殘留筆數。
- [X] T040 [P] [US3] 在 `apps/api/src/verification/redis.ts` 完成 `redis` 組：依 `research.md` 設定本輪短期鍵，核對立即讀回、剩餘期限和契約指定時間窗內自然過期的證據。
- [X] T041 [P] [US3] 在 `apps/api/src/verification/realtime.gateway.ts` 完成 `realtime` 組：依契約實作 `/verify` 授權及 `probe:message`，中斷底層傳輸，驗證原用戶端重新授權後只採計新送達的本輪訊息。
- [X] T042 [P] [US3] 在 `apps/api/src/verification/livekit.ts` 實作限房發證及 `POST /verify/livekit/events`，用官方 SDK 驗證原文與標頭，再比對身分、房間並去重；以受控案例驗證發證及拒絕改動副本，不計為實際入房通過。
- [X] T043 [P] [US3] 在 `scripts/verify/runtime.ts` 串接 `runtime` 與 `connectivity` 兩組，取得工具和容器證據，重用 `tests/browser/probe.spec.ts` 的真實互通流程，從主機只停啟本輪 API，逐次記錄時間、狀態與新識別。
- [X] T044 [US3] 在 `apps/api/src/verification/main.ts`、`apps/api/src/verification/verification.module.ts` 整合驗證專用入口；在 `scripts/verify/groups.ts` 依 `contracts/verification.md` 註冊六鍵、就緒和觀測期限，先完成停啟再驗證即時及直播，個別受阻不跳過其他獨立組。
- [X] T045 [US3] 在 `scripts/verify/run.ts` 與 `scripts/verify/clean.ts` 接入 T034、T036–T037、T044，實作互斥、臨時密鑰、控制資料比對及中斷快照。依 `contracts/verification.md` 實作中斷或清理失敗後的清理重試，每次先核對輪次已停及資源歸屬，只釋放本輪剩餘資源，不改寫原報告。待 T038、T042、T044、接收端與本輪密鑰就緒才執行 T031 真實入房及通知驗證；依 `data-model.md` 的 `VerificationRun.finishedAt`、`VerificationRun.blocker`、`VerificationRun.ready` 處理清理受阻。
- [X] T046 [US3] 在 `scripts/verify/pair.ts`、`scripts/verify/run.ts`、`package.json` 接上 `verify`、`verify:pair`、`verify:clean`、故障模式及退出碼；連跑拒絕未完成或歷史報告，`test:acceptance` 加入 T033 樣本判讀且與實測報告分離。
- [X] T047 [US3] 依 `specs/001-live-commerce-monorepo/quickstart.md` 第 3–4 節重跑 T029–T033、`test:acceptance`、`verify`、`missing-livekit`、`drop-join-event` 和 `verify:pair`；在 `.artifacts/acceptance/us3.txt` 記錄維護者判讀、各輪識別、退出碼、控制資料與密鑰檢查結果。

**Checkpoint**：SC-004、SC-005 分別驗收判讀與重跑。單輪完成且六組全過才可開始業務開發；
同版本同環境連續兩次通過才符合框架重跑要求。資源不足時保留未驗證紀錄，不勾選未完成的驗收。

## Phase 6: Polish & Cross-Cutting Concerns

**目的**：確認三個故事一起交付仍符合章程，且文件、腳本及實際結果一致。

- [X] T048 [P] 依 `contracts/verification.md` 核對 `README.md` 全部根指令、環境範例、退出碼、缺資源處理、私人轉送前提、報告判讀與限本輪清理；移除未支援或需未記載手動修改的步驟。
- [X] T049 [P] 在 `tests/integration/verification.test.ts` 加入跨故事回歸：保留開發環境執行故障與清理，確認驗證入口未暴露、開發服務不變、控制資料未改、終端與公開輸出無測試密鑰。
- [X] T050 在最後交付版本依 `specs/001-live-commerce-monorepo/quickstart.md` 核對 SC-001 至 SC-006。SC-001 僅可沿用同版同說明的兩份完整首次紀錄，否則另請兩名首次使用者驗收；其餘項目重新執行，確認連續兩輪均使用最終版本。於 `.artifacts/acceptance/final.txt` 逐項記錄版本、結果、證據位置及阻塞原因。

## Dependencies & Execution Order

### Phase Dependencies

```text
Phase 1 T001–T004 → Phase 2 T005–T008 → US1 T009–T020 (MVP)
                                         ↓
                                      US2 T021–T027
                                         ↓
                                      US3 T028–T047 → Phase 6 T048–T050
```

### User Story Dependencies

- US1 只依賴共同基礎；交付後可停止在本機展示階段。
- US2 使用 US1 的共用契約及兩端實際程式；驗收時不啟動另一端或驗證服務。
- US3 使用 US1 的互通流程與 US2 的建置輸出、檢查入口；驗收不依賴既有開發容器或歷史證據。

### Within Each User Story

依編號順序執行；下列同批任務均以前一批完成為前提。先確認失敗案例，再完成模型、服務與整合，
每個故事達到其獨立驗收條件後再交付。缺少環境時記錄受阻項，不將其標成成功。

### Parallel Opportunities

T001 後可同時設定三個工作區（T002–T004）；鎖檔完成後可平行處理忽略清單和工具檢查（T006–T007）。
最後文件核對與回歸案例可平行（T048–T049），再進行 T050。不同批次若更動相同檔案須依序整合。

## Parallel Example: User Story 1

T009–T011 分別撰寫契約、瀏覽器及啟停案例。T012 完成後平行進行 T013–T015；
匯合後 T016–T018 各自負責 API、檢查頁與代理。T019 再整合根指令。

## Parallel Example: User Story 2

T021 與 T022 平行建立反例與工作區驗收。其後 T023–T025 分別完成 web、api 與共用套件指令；
等待三者完成，再由 T026 統一處理根指令及退出碼。

## Parallel Example: User Story 3

T028 備妥依賴後，T029–T033 可分檔撰寫案例。T034–T036 分工建立版本、測試遷移與報告結構。
T038 後可平行開發 T039–T043；T045 整合後才執行 T031 真實入房驗收。同一工作區的完整驗證必須逐輪執行。

## Implementation Strategy

### MVP First (User Story 1 Only)

先完成 T001–T020。示範不啟動 PostgreSQL、Redis、Socket.IO 或 LiveKit 也能互通與復原；
這是開發框架的 MVP，不是商城上線或業務開發許可。

### Incremental Delivery

US2 加入獨立建置與相容性診斷，再以 US3 產出真實證據。最後以同一交付版本重驗跨故事行為。

### Parallel Team Strategy

同一批可按檔案分工；根目錄腳本、鎖檔、同一份報告及容器生命週期均由對應整合任務統一處理。

## Notes

未經核准不得以 Node.js 替換 Bun。會員、商戶、交易、實際影音播放、公開部署及容量驗收均不在本次範圍。

## Phase 7: Convergence

- [X] T051 Isolate per-group service readiness in `scripts/verify/run.ts` so an unavailable service marks only affected group(s) `unverified` while independent groups still run, and enforce `readinessTimeoutMs` and `observationDeadlineMs` from `scripts/verify/groups.ts` across all group executions per FR-008, US3/AC2, T044 (partial)
- [X] T052 Align root `package.json` and `bun.lock` with the TypeORM `1.1.4` baseline in `apps/api/package.json` by removing or upgrading the conflicting root `typeorm` `0.3.31` devDependency and verifying frozen-lockfile install and tests per plan: TypeORM 1 dependency baseline, T028 (contradicts)
- [X] T053 Add missing integration tests in `tests/integration/verification.test.ts` covering concurrent `verify` lock rejection, signal interruption snapshots, control-data tamper detection, report write-failure snapshot preservation, `VERIFY_FAULT=drop-join-event`, `verify:pair` rejecting cleanup-failed runs, and `verify:clean` rejecting completed runs and running locks, and guard error-path metadata writes in `scripts/verify/run.ts` per FR-008, FR-010, T032 (partial)
- [X] T054 Tighten `validateVerificationRun` in `scripts/verify/report.ts` to validate `status` and `approval` enums, require non-empty `alternatives` when `approval` is `pending`, `approved`, or `rejected` (and `not_applicable` otherwise), and reject non-null `blocker` on finished runs, with matching cases in `tests/contract/report.test.ts` per FR-008, FR-009, data-model: VerificationRun & GroupResult, T037 (partial)
- [X] T055 Re-run `test:acceptance`, `VERIFY_FAULT=missing-livekit`, `VERIFY_FAULT=drop-join-event`, and `verify:pair` on the final converged `versionId` and update `.artifacts/acceptance/final.txt` with current version, run IDs, evidence paths, and any external-environment blockers per SC-004, SC-005, T050 (partial)
- [X] T056 Detect the actual Playwright/Chromium browser version in `scripts/verify/version.ts` instead of hardcoding `"136.0.7103.25"`, recording `null` and an explanatory entry in `environment.notes` when unavailable per FR-008, data-model: VerificationRun.environment, T034 (partial)
- [X] T057 Move run-lifecycle clean metadata out of `.artifacts/compat/<runId>/meta.json` in `scripts/verify/run.ts` and `scripts/verify/clean.ts` so each `.artifacts/compat/<runId>/` directory contains only `report.json` and `summary.txt` per contracts/verification.md (contradicts)
- [X] T058 Remove the undocumented `MOL_SIMULATE_CLEANUP_FAILURE` environment hook from `scripts/verify/run.ts` and simulate cleanup failure via test doubles in `tests/integration/verification.test.ts` (or document and justify it if intentionally retained) per contracts/verification.md, quickstart.md (unrequested)
- [X] T059 Add a negative test in `tests/integration/workspace.test.ts` confirming that when any required check or build step fails, `scripts/workspace.ts` identifies the failing package and exits with code `1` per FR-005, T022 (partial)
- [X] T060 Enforce the strict `PROBE_TIMEOUT_MS` (10,000 ms) threshold without the +250 ms slack in `assertConnectivityCycles` in `scripts/verify/runtime.ts` for both stop detection and recovery per FR-003, SC-002, T043 (partial)
- [X] T061 Add test cases in `tests/browser/livekit.spec.ts` covering mismatched participant identity in the expected room (not counted) and webhook notification timeout behavior per FR-007, T031 (partial)

