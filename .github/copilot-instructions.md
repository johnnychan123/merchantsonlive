# Copilot Instructions — MerchantsOnLive Monorepo

TypeScript monorepo for a Taiwan Traditional-Chinese, mobile-first multi-merchant live-commerce platform, currently implementing the development foundation and 6-group runtime compatibility verification framework.

## Build, Check, and Test Commands

All commands run from the repository root with **Bun `1.3.5`** (`bun install --frozen-lockfile`). Containerized commands require an explicit absolute path for `PODMAN_COMPOSE_PROVIDER` (never inferred from `PATH`):

```sh
export PODMAN_COMPOSE_PROVIDER=/usr/libexec/docker/cli-plugins/docker-compose
```

### Static Checks & Builds (no containers required)

`packages/contracts` exports compiled files from `./dist/index.js`, so root workspace scripts always build `@mol/contracts` first.

```sh
bunx tsc -p tsconfig.json --noEmit  # Type-check scripts/ and tests/
bun run check                       # contracts build+check, web check, api check, 6 contract counterexamples
bun run check:web                   # @mol/contracts + apps/web typecheck & unit tests
bun run check:api                   # @mol/contracts + apps/api typecheck & NestJS DI/reflection tests
bun run build                       # Build @mol/contracts, apps/web (Vite), apps/api (tsc)
bun run build:web                   # Build @mol/contracts + apps/web only
bun run build:api                   # Build @mol/contracts + apps/api only
bun run test:acceptance             # Spec acceptance suite (probe states, API producer, 6 counterexamples, report samples)
```

### Running Tests (Full Suites & Single Tests)

```sh
# Single test file (build contracts first if packages/contracts changed)
bun run --cwd packages/contracts build
bun test tests/contract/probe.test.ts

# Single test case by name filter
bun test tests/integration/verification.test.ts -t "executeGroupsWithIsolation"

# All contract, LiveKit, and integration suites (includes live Podman lifecycle & fault tests)
PODMAN_COMPOSE_PROVIDER=/usr/libexec/docker/cli-plugins/docker-compose \
  bun test tests/contract/ tests/browser/livekit.spec.ts tests/integration/

# Live Playwright browser probe against the dev stack (requires `bun run dev` running)
PODMAN_COMPOSE_PROVIDER=/usr/libexec/docker/cli-plugins/docker-compose \
  bun run dev && bun run test:probe && bun run stop
```

### Dev Lifecycle & 6-Group Compatibility Verification

```sh
bun run doctor                          # Check Bun 1.3.5, rootless Podman, Compose provider, and isolation evidence (no side effects)
bun run dev                             # Start web + api only (idempotent; does NOT start Postgres/Redis/LiveKit)
bun run dev:web / bun run dev:api       # Start single service
bun run stop / stop:web / stop:api      # Stop workspace-owned containers only

bun run verify                          # Run 1 isolated 6-group verification pass -> .artifacts/compat/<runId>/{report.json,summary.txt}
bun run verify:pair                     # Run 2 consecutive passing passes of identical versionId & environmentId (disallows VERIFY_FAULT)
VERIFY_FAULT=missing-livekit bun run verify   # Omit LiveKit -> livekit: unverified, exit 2
VERIFY_FAULT=drop-join-event bun run verify   # Drop webhook -> livekit: failed, exit 1
bun run verify:clean <runId>            # Idempotently clean resources for a stopped, incomplete run in this workspace
```

## High-Level Architecture

- **Workspaces (`packages/contracts`, `apps/web`, `apps/api`)**:
  - `@mol/contracts` (`packages/contracts/src/probe.ts`): Single source of truth for probe constants (`PROBE_ENDPOINT`, `PROBE_TIMEOUT_MS = 10_000`), Zod schemas, and types shared across web, api, scripts, and tests. Keep `specs/001-live-commerce-monorepo/contracts/probe.openapi.yaml` aligned with schema changes.
  - `@mol/web` (`apps/web`): React 19 + Vite 7 frontend. `apps/web/vite.config.ts` implements `strictProbeProxyPlugin`, which proxies **only** `GET /api/dev/probe` to `API_UPSTREAM` (`http://api:3000`), strips cache headers (`Cache-Control: no-store`), and explicitly returns `404` for `/verify`, `/verify/*`, and any other `/api/*` path.
  - `@mol/api` (`apps/api`): NestJS 12 modular monolith running directly on Bun (`src/main.ts` for dev; `src/verification/main.ts` for isolated verification runs exposing `/verify/*` endpoints for Postgres, Redis, Socket.IO `/verify`, and LiveKit webhooks/tokens).
- **Two Separate Container Stacks (`infra/`)**:
  - **Dev stack (`infra/compose.dev.yaml`, `scripts/compose.ts`)**: Runs only `api` and `web` on bridge `dev-internal`. Only `web` publishes `127.0.0.1:${WEB_PORT:-5173}:5173`; `api` never publishes host ports. Project name is scoped per user/workspace (`mol-dev-<user>-<uid>-<hash>`).
  - **Verification stack (`infra/compose.verify.yaml`, `scripts/verify/run.ts`)**: Ephemeral per-run Compose project (`mol-verify-<shortRunId>`) with **zero host port publications** and **zero container socket mounts**. Uses `infra/Containerfile` targets (`api`, `web`, `verify-api`, `verify-browser`) plus pinned Postgres 19, Redis 7, and LiveKit v1.8.4 images. Host orchestrator drives probes via `podman exec` inside `verify-browser`.
- **Verification Orchestration (`scripts/verify/`)**:
  - `groups.ts` defines the 6 groups (`runtime`, `connectivity`, `postgres`, `redis`, `realtime`, `livekit`), their required services, `readinessTimeoutMs`, and `observationDeadlineMs`.
  - `run.ts` acquires `.artifacts/compat/.lock`, isolates service readiness per group so an unready service marks only dependent groups `unverified` while independent groups still run, snapshots intermediate state on `SIGINT`/`SIGTERM`, checks control-data integrity before teardown, cleans up run-scoped resources, and publishes the final report.
  - `report.ts` enforces schema validation, secret redaction (`redactSecrets`), `ready` calculation, and exit-code precedence.
  - `version.ts` computes `versionId` (SHA-256 over root config files + `apps/`, `packages/`, `scripts/`, `tests/`, `infra/`, excluding `node_modules/`, `dist/`, `.artifacts/`) and `environmentId` (including dynamically detected Playwright Chromium version).

## Key Conventions

- **Governance & Stack Constraints (`.specify/memory/constitution.md`)**:
  - The project constitution takes precedence over feature specs and implementation plans. Review its 5 core principles (merchant isolation, user-identity vs login-method separation, single-store checkout & inventory transactions, recoverable live state with media/commerce separation, E2E verification) before designing business features.
  - **Bun `1.3.5` is mandatory**; do not replace Bun with Node.js without explicit approval.
  - **TypeORM `1.1.4`** is aligned across root `package.json` and `apps/api/package.json`; schema changes must use explicit migrations (`synchronize` disabled). PostgreSQL is the sole source of truth for commerce/live state; Redis is only for rate-limiting, pub/sub, and short-lived TTL state; LiveKit handles all WebRTC media (never proxy media through NestJS or Socket.IO).
  - Shared `@mol/contracts` schemas must not replace server-side input/auth validation.
- **NestJS Decorator Metadata**:
  - `tsconfig.json` and `apps/api/tsconfig.json` require `experimentalDecorators: true`, `emitDecoratorMetadata: true`, and `useDefineForClassFields: false`, with `import "reflect-metadata"` loaded first. Both direct TS (`bun src/main.ts`) and compiled JS (`bun dist/main.js`) must preserve constructor parameter metadata.
- **Rootless Podman & `aardvark-dns` Behavior**:
  - `scripts/doctor.ts` and `scripts/compose.ts` fail fast with exit code `2` (creating zero containers) if `PODMAN_COMPOSE_PROVIDER` is missing/relative or personal isolation cannot be proven (root-owned `/run/mol/dev-isolation.json` or `/etc/mol/dev-isolation.json` on shared hosts; single-user VM detection on dedicated VMs).
  - Under rootless Podman `4.9.3` + `aardvark-dns 1.4.0`, stopping/starting `api` reassigns its bridge IP and `aardvark-dns` drops UDP queries for stopped containers (causing 10s glibc stalls). To handle this reliably: `apps/web/vite.config.ts` resolves `API_UPSTREAM` via uncached `getent ahostsv4` (`1100ms × 2`), compose services configure `dns_opt: ["timeout:1", "attempts:2"]`, and `api` restart readiness in `scripts/compose.ts` and `scripts/verify/run.ts` verifies `web -> api` probe `200` with bounded probe timeouts.
- **Verification Reports, Secrets & Exit Codes**:
  - Each `.artifacts/compat/<runId>/` directory must contain **only** `report.json` and `summary.txt` (mode `0600`). Do not write extra metadata files inside `<runId>/`; lifecycle clean metadata belongs in `.artifacts/compat/.meta/` (or outside `<runId>/`).
  - `report.json` is the sole release gate (`summary.txt` is human-readable only). `approval` status (`pending`/`approved`/`rejected`) requires non-empty `alternatives` and never substitutes for `status: "passed"`.
  - Ephemeral verification credentials are generated in-memory per run, never committed, and must pass `redactSecrets` before writing reports or stdout.
  - Exit-code precedence for `verify`: `2` (interrupted / cleanup unconfirmed / control-data mismatch / write failure -> `finishedAt: null`) > `1` (completed with any `failed` group) > `2` (completed with no `failed` but any `unverified` group) > `0` (completed with all 6 groups `passed`, `ready: true`).
  - `verify:clean <runId>` must never mutate an existing `report.json` or affect `dev` containers or other runs.
- **Contract Consistency Tests**:
  - `tests/contract/probe.test.ts` validates 6 controlled consumer (`web`) and producer (`api`) counterexamples (missing `checkId`, invalid `status: "ok"`, semantic `unavailable`/stopping mismatch) without mutating source files.
