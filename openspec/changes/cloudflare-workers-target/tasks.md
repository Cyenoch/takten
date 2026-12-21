# Tasks

## 1. Project Configuration & Target Registration (`@takten/tools-host`, `@takten/cli`)

- [x] 1.1 Add `"cloudflare"` to `TARGETS` in `packages/tools/host/src/project.ts` with `platformOf("cloudflare") === "web"`, add `targets.cloudflare` schema (`name`, `compatibilityDate`, `compatibilityFlags`, `mode: "auto" | "static" | "fullstack" | "worker"`, `plan: "free" | "paid"`, `notFoundHandling`, `coopCoep`, non-secret `bindings`), and add `server.workerEntry`; verify with schema unit tests covering valid defaults, mode validation, secret-free binding structure, and rejection of excess properties.
- [x] 1.2 Wire `"cloudflare"` into `packages/tools/cli/src/commands/build.ts` (`takten build --target cloudflare`), explicitly reject `--aot` for `cloudflare` with usage exit code, and add `cloudflare.json` as `markedFile("cloudflare")` in `packages/tools/build/src/output.ts`; verify via CLI argument & output-marker unit tests.

## 2. Static Web Packaging for Cloudflare Workers Static Assets (`@takten/build`)

- [x] 2.1 Implement `packages/tools/build/src/cloudflare.ts` for `static` mode: reuse `packageWeb` into `dist/cloudflare/public/`, generate `public/_headers` (immutable caching on `/code/*`, `/assets/*`, `/subpackages/*`, `no-cache` on `/index.html` and `/`, security headers, optional COOP/COEP), generate static-assets `wrangler.jsonc` (without `main`), and write `cloudflare.json` manifest; verify with unit tests asserting generated files, headers, and atomic `replaceOutput` behavior.
- [x] 2.2 Add Cloudflare host-limit build checks in `@takten/build` validating the 25 MiB per-static-asset ceiling and plan-tier static file count limits (20,000 Free / 100,000 Paid), failing with actionable file-path diagnostics without overwriting prior output; verify with unit tests for both passing and over-limit fixtures.

## 3. Precompiled `WebAssembly.Module` & `workerd` Platform (`@takten/platform`, `@takten/physics2d-box2d`)

- [x] 3.1 Extend `HeadlessOptions` in `packages/platform/src/headless.ts` with `wasmModules?: Readonly<Record<string, WebAssembly.Module>>` and optional `loadWasm` hook, and add `@takten/platform/workers` (`workersPlatform`) implementing `PlatformApi` on Web Standards without `bun:*` or `node:*` imports (failing with explicit `WasmError` when a requested module is missing instead of attempting dynamic byte compilation); verify `tsconfig.games.json` typecheck and unit tests under a harness that throws `CompileError` on `WebAssembly.compile` / byte-buffer `WebAssembly.instantiate`.
- [x] 3.2 Update `packages/backends/physics2d-box2d` to accept/instantiate precompiled `WebAssembly.Module` via `platform.loadWasm` (and export `backendOn` + `IMPORTS` cleanly) without dynamic byte compilation; verify with a 600-step determinism test confirming bit-identical ECS world hashes between `workersPlatform` (with dynamic WASM disabled) and standard Bun headless execution.

## 4. Runtime-Portable `@takten/server` Core & `@takten/server/cloudflare`

- [x] 4.1 Migrate portable `@takten/server` modules (`auth/accessToken.ts`, `auth/sessionStore.ts`, `auth/providers.ts`, `tickets.ts`, `db/idempotency.ts`, `db/migrator.ts`) from Bun-only `CryptoHasher` to Web Crypto (`crypto.subtle` / `crypto.getRandomValues`) and decouple `rpc/streamLease.ts` from `../db/bunSqlClient`; verify all existing `@takten/server` unit tests remain green and a dependency-graph test confirms zero transitive `bun` / `bun:*` / `@effect/platform-bun` imports in portable server subpaths.
- [x] 4.2 Implement `@takten/server/cloudflare` (`packages/server/src/cloudflare/`) with structural Cloudflare binding types (zero `@cloudflare/workers-types` global pollution): `createWorkerHandler` composing Effect `HttpRouter.toWebHandler`, Effect `RpcServer` HTTP/WS handlers, `/healthz` (`no-store`), Durable Object room upgrade routing, and `env.ASSETS.fetch(request)` fallback; verify with unit tests covering all four routes and Effect `Scope` cleanup.
- [x] 4.3 Implement `createRoomDurableObject` in `@takten/server/cloudflare` bridging Cloudflare `WebSocketPair` and WebSocket Hibernation (`acceptWebSocket`, `webSocketMessage`, `webSocketClose`, `webSocketError`) to `ServerWsTransport` (`ServerSocketLike`) with ticket authentication, bounded outbound queues, deterministic stepping during active matches, and timer/App-scope release when empty; verify with unit tests covering rejected unauthenticated upgrade, 2-player stepping, reconnect to authorized seat, and idle resource release.
- [x] 4.4 Implement scoped Cloudflare storage layers in `@takten/server/cloudflare` for D1 (`SqlClient` + `TaktenDbMeta` SQLite dialect), R2 (`S3StorageDriver`), and KV (`KeyValueStore`); verify with compare-and-swap account-save concurrency tests confirming exactly one winner per expected revision.

## 5. Worker Bundling (`fullstack` & `worker` Modes) & End-to-End Verification

- [x] 5.1 Implement `workerWasmImports` and `bundleCloudflareWorker` in `packages/tools/build/src/cloudflare.ts` / `bundle.ts` to bundle `server.workerEntry` for `workerd` ESM with `@project/*` virtual modules in memory, emit sibling `wasm/*.wasm` files with static ES imports, reject Bun-only (`bun`, `bun:*`, `@effect/platform-bun`) and unsupported Node-only imports, warn if `@takten/physics2d-rapier` is bundled, and enforce Cloudflare compressed Worker + WASM size limits (3 MiB Free / 10 MiB Paid); verify with unit tests covering `fullstack` (`run_worker_first` scoping), `worker`-only mode, missing `server.workerEntry` failure, static `.wasm` import preservation, forbidden Bun import rejection, and bundle-size failure.
- [x] 5.2 Run end-to-end integration verification: build `examples/lampwright` (`static` mode) and a fullstack fixture with Box2D + Durable Object room (`fullstack` and `worker` modes) via `takten build --target cloudflare`, validate generated `wrangler.jsonc` and `_headers`, run `bun run check`, `bun run test`, and `openspec validate --all --strict --no-interactive`.

## Workflow follow-up

- Archive `cloudflare-workers-target` after implementation and review pass all gates.
- Sync specs and verify `openspec validate --all --strict --no-interactive`.
