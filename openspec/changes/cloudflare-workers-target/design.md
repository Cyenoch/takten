# Design

## Context

See `proposal.md` for motivation. Three verified repository facts shape the design:

1. **Web client output is already static-edge ready**: `packageWeb` (`packages/tools/build/src/web.ts`) outputs `index.html`, content-hashed `code/*.js`, content-hashed `assets/*` and `subpackages/*`, and `assets/wasm/*.wasm` using relative URLs. `@takten/api-client` (`resolveApiBaseUrl`) already defaults web API requests to same-origin `""`, which aligns directly with Cloudflare Workers Static Assets + same-origin Worker routes.
2. **`workerd` WASM and runtime constraints**: Cloudflare Workers forbid dynamic `WebAssembly.compile(bytes)` / `WebAssembly.instantiate(bytes)` at runtime (`CompileError: Wasm code generation disallowed by embedder`), enforce a 128 MiB per-isolate memory ceiling (JS heap + WASM linear memory), enforce 25 MiB per static asset file and 20,000 (Free) / 100,000 (Paid) static asset counts, and enforce 3 MiB (Free) / 10 MiB (Paid) compressed Worker bundle limits. Currently `headlessPlatform.loadWasm` (`packages/platform/src/headless.ts`) dynamically instantiates raw bytes, and `bundleServer` (`packages/tools/build/src/bundle.ts`) hardcodes `target: "bun"` without `.wasm` static-import handling.
3. **`@takten/server` portability split**: `packages/server/src/http.ts`, `wsTransport.ts` (`ServerWsTransport` + 3-method `ServerSocketLike`), `roomState.ts`, `rpc/server.ts`, and `rpc/wsProtocol.ts` are already runtime-agnostic in design, while `auth/*`, `db/idempotency.ts`, `db/migrator.ts`, `storage/*`, and transitively `rpc/streamLease.ts` import `CryptoHasher` or `SQL` from `"bun"`.

## Goals / Non-Goals

**Goals:**

- Single-command `takten build --target cloudflare` supporting three deployment topologies (`static`, `fullstack`, `worker`) into an atomic, Wrangler-ready `dist/cloudflare/` directory.
- Zero duplication of client builds: `"cloudflare"` maps onto `platformOf("cloudflare") === "web"` and reuses `packageWeb` and all web asset/atlas/image/audio pipelines.
- First-class deterministic simulation on `workerd` and Durable Objects using Box2D 3.2 (`box2d.wasm`, ~100 KiB brotli, per-`App` isolated instances, 4 stub WASI imports) via static ES `.wasm` module imports and precompiled `WebAssembly.Module` instantiation.
- Clean separation of portable `@takten/server` core from Bun-only adapters, plus `@takten/server/cloudflare` for Worker fetch routing, Durable Object authoritative rooms with WebSocket Hibernation, and D1/R2/KV binding adapters.
- Zero leakage of `wrangler` or `@cloudflare/workers-types` into portable runtime packages (`tsconfig.games.json` stays `ES2022`, `types: []`).

**Non-Goals:**

- Adding a `takten deploy` CLI wrapper around `wrangler deploy` or managing Cloudflare account OAuth tokens/secrets inside Takten (users run `wrangler dev` / `wrangler deploy` directly against `dist/cloudflare/wrangler.jsonc`).
- Supporting Bun AOT (`--aot`) for `cloudflare` (Workers execute JS/ESM + WASM on `workerd`, not native binaries).
- Fixing Rapier's upstream wasm-bindgen module-global singleton limitation on multi-tenant `workerd` isolates (Box2D 3.2 is the recommended and officially verified Workers physics backend; Rapier caveats are documented explicitly).
- Running rendering, WebGL2, WebGPU, or WebAudio inside Cloudflare Workers (Workers host client static assets and/or headless authoritative server logic).

## Package Ownership & Runtime Targets

| Capability                                                                                                                                                                                | Owning Package            | Runtime Target Boundary                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------ |
| `TARGETS` (`"cloudflare"`), `platformOf`, `takten.json` schema (`targets.cloudflare`, `server.workerEntry`)                                                                               | `@takten/tools-host`      | Tooling (Bun)                              |
| `packageCloudflare`, Worker ESM bundler with static `.wasm` imports, `_headers` / `wrangler.jsonc` / `cloudflare.json` emission, Cloudflare host-limit & import checks                    | `@takten/build`           | Tooling (Bun)                              |
| `takten build --target cloudflare` routing & `--aot` rejection                                                                                                                            | `@takten/cli`             | Tooling (Bun)                              |
| `HeadlessOptions.wasmModules` / `loadWasm` hook, `@takten/platform/workers` (`workersPlatform`)                                                                                           | `@takten/platform`        | Portable ES2022 (`tsconfig.games.json`)    |
| Precompiled `WebAssembly.Module` instantiation support for Box2D 3.2                                                                                                                      | `@takten/physics2d-box2d` | Portable ES2022 (`tsconfig.games.json`)    |
| Web Crypto migration in portable core (`auth`, `tickets`, `rpc/streamLease` decoupling) + `@takten/server/cloudflare` (`createWorkerHandler`, `createRoomDurableObject`, D1/R2/KV layers) | `@takten/server`          | Server (portable `workerd` + Bun subpaths) |

## Decisions

### Decision 1: Add `"cloudflare"` to `TARGETS` with `platformOf("cloudflare") === "web"` rather than adding a new `PlatformTarget`

- **Rationale**: Client code hosted on Cloudflare Workers still executes in the user's browser (`web` platform). Keeping `PLATFORM_TARGETS = ["web", "wechat", "douyin", "native"]` and mapping `platformOf("cloudflare") = "web"` lets games automatically reuse `*.web.ts`, `import.meta.env.PLATFORM === "web"`, web atlas/image/audio settings, and `packageWeb` with zero duplicate target configuration.
- **Alternative considered**: Adding `"cloudflare"` to `PLATFORM_TARGETS` or `SERVER_TARGETS`. Adding to `PLATFORM_TARGETS` would force projects to duplicate `*.web.ts` overrides and plugin format maps; adding only to `SERVER_TARGETS` would exclude pure static web games from `takten build --target cloudflare`.
- **Mode resolution (`targets.cloudflare.mode`)**: `"auto"` (default) resolves to `"fullstack"` when `server.workerEntry` is declared and `"static"` otherwise. Explicit `"static"`, `"fullstack"`, or `"worker"` override auto-detection, with `"fullstack"`/`"worker"` failing fast if `server.workerEntry` is missing.

### Decision 2: Generate `wrangler.jsonc` + `public/_headers` + `cloudflare.json` inside `dist/cloudflare/`

- **Rationale**: Cloudflare Workers Static Assets natively consume `wrangler.jsonc` and `public/_headers` with zero extra Worker CPU billing for static asset fetches. Scoping `assets.run_worker_first` to `[apiPrefix + "/*", rpcPrefix + "/*", wsPrefix + "/*", "/healthz"]` in `fullstack` mode ensures static game assets bypass the Worker isolate entirely while API, RPC, room WebSockets, and health checks hit `worker.js` first.
- **Alternative considered**: Serving static assets inside `worker.js` via Workers Sites / KV, or targeting deprecated Cloudflare Pages (`_worker.js`). Workers Static Assets is Cloudflare's unified platform, supports up to 25 MiB per file (ideal for compressed textures/audio/WASM), and runs fullstack + Durable Objects cleanly under one Worker.
- **Cache & header policy**: Content-hashed paths (`/code/*`, `/assets/*`, `/subpackages/*`) get `Cache-Control: public, max-age=31536000, immutable`; `/index.html` and `/` get `Cache-Control: no-cache`; all paths get `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`; `targets.cloudflare.coopCoep: true` adds COOP/COEP headers when needed.
- **Marker & atomicity**: `cloudflare.json` serves as `markedFile("cloudflare")` in `packages/tools/build/src/output.ts` so `replaceOutput` stages and atomically swaps `dist/cloudflare/` without risking unrelated directories.

### Decision 3: Static ES `.wasm` imports + `wasmModules` in `@takten/platform` (zero runtime WASM compilation)

- **Rationale**: `workerd` rejects `WebAssembly.compile(bytes)` and `WebAssembly.instantiate(ArrayBufferView)`. When bundling `server.workerEntry` for `cloudflare`, `@takten/build` uses a Workers-specific WASM bundler plugin (`workerWasmImports`) that:
  1. Copies each used `.wasm` binary to `dist/cloudflare/wasm/<basename>.wasm`.
  2. Leaves a static external ES import (`import wasmMod from "./wasm/<basename>.wasm"`) in `worker.js` so Wrangler precompiles it into a `WebAssembly.Module` binding at upload/dev time.
  3. On the runtime side, `HeadlessOptions` gains `wasmModules?: Readonly<Record<string, WebAssembly.Module>>` and `loadWasm?: PlatformApi["loadWasm"]`, and `@takten/platform/workers` wraps this cleanly. `physics2d-box2d` passes either the precompiled `WebAssembly.Module` (when imported directly in `workerd`) or the logical path `"wasm/box2d.wasm"` to `platform.loadWasm(source, IMPORTS)`, which instantiates via `WebAssembly.instantiate(mod, imports)` with zero dynamic compilation.
- **Alternative considered**: Inlining `.wasm` as base64 and compiling at runtime (impossible on `workerd`), or rewriting Box2D into JS (destroys determinism and performance).
- **Determinism guarantee**: Because `box2d.wasm` is identical binary code with 4 deterministic stub WASI imports and pure IEEE-754 WASM MVP instructions (no SIMD divergence), `WebAssembly.instantiate(module, IMPORTS)` inside `workerd` produces bit-identical ECS world hashes to Bun headless and browser WebGL/WebGPU clients.

### Decision 4: Decouple `@takten/server` portable core via Web Crypto & structural Cloudflare types

- **Rationale**: Rather than forking `@takten/server` into a separate package (which would violate single capability ownership), we remove unnecessary `"bun"` runtime imports from `@takten/server`'s portable core:
  - Replace `CryptoHasher` from `"bun"` with standard Web Crypto (`crypto.subtle.digest`, `crypto.subtle.importKey`/`sign`/`verify`, `crypto.getRandomValues`) in `auth/accessToken.ts`, `auth/sessionStore.ts`, `auth/providers.ts`, `tickets.ts`, `db/idempotency.ts`, and `db/migrator.ts` (keeping pure-JS SHA-256 fallback only where synchronous hashing is strictly required, e.g., deterministic migration/key hashing without async overhead).
  - Decouple `rpc/streamLease.ts` from `../db/bunSqlClient` (depend on `SqlClient` / service interfaces, not the Bun driver implementation).
  - Add `@takten/server/cloudflare` subpath export with structural TypeScript interfaces for Cloudflare bindings (`CfExecutionContext`, `CfFetcher`, `CfDurableObjectNamespace`, `CfDurableObjectState`, `CfWebSocket`, `CfD1Database`, `CfR2Bucket`, `CfKVNamespace`) so `@takten/server` requires zero global `@cloudflare/workers-types` dependency while remaining assignable to real Wrangler types.
- **Alternative considered**: Creating a separate `@takten/server-cloudflare` package. Rejected to keep authoritative server hosting, RPC, and storage adapters under single capability ownership in `@takten/server` (matching `@takten/platform/web`, `@takten/platform/native`, `@takten/platform/workers`).

### Decision 5: Durable Object authoritative room lifecycle & WebSocket Hibernation

- **Rationale**: Each match room maps 1:1 to a Durable Object instance (`idFromName(roomId)`), giving strong single-threaded serialization, geographic proximity, and automatic isolation without external Redis room-ownership leases.
  - At WebSocket upgrade, `createRoomDurableObject` validates the signed room ticket (using portable Web Crypto HMAC) before calling `state.acceptWebSocket(serverSocket)` and attaching seat metadata via `serverSocket.serializeAttachment(...)`.
  - `ServerWsTransport` (`packages/server/src/wsTransport.ts`) already requires only a 3-method `ServerSocketLike` (`sendBinary`, `getBufferedAmount`, `close`), bridged directly onto Cloudflare's `WebSocket` (note: Cloudflare's `WebSocket` does not expose `bufferedAmount`, so the adapter tracks bounded outbound queue limits explicitly and closes slow peers cleanly).
  - During an active match (1+ connected seats), the DO steps the deterministic `App` at the configured fixed step rate (`setInterval` driving `platform.clock.advance(stepMs)`), staying awake only while the match is active. When all seats disconnect (or the match ends and drains), the DO clears its step timer, releases the `App` scope (freeing ECS Arena + Box2D linear memory), and allows Cloudflare to hibernate/evict the DO with zero idle duration cost.
- **Alternative considered**: Running simulation on Durable Object Alarms. Alarms have ~1 second minimum granularity and cannot drive 30–60 Hz action simulation; alarms remain suitable only for idle cleanup deadlines or turn-based rooms.

## Risks / Trade-offs

- **[Durable Object 128 MiB isolate memory limit]** → One rollback room with default `maxPrediction` (13 snapshots + checkpoints) consumes ~14–29 MiB for a 1–2 MiB Arena; multiple rooms sharing one isolate or oversized Arenas can OOM. Mitigation: Default to one room per DO, expose explicit Arena/rollback memory budget diagnostics in `createRoomDurableObject`, and release the `App` `Scope` immediately on room drain/empty.
- **[Workers 3 MiB Free / 10 MiB Paid compressed bundle ceiling]** → Heavy server dependencies (or Rapier at 681 KiB brotli) can push bundles over Free-tier limits. Mitigation: Bundle `worker.js` with `minify: true` and tree-shaking, keep Box2D (~100 KiB brotli) as default, and enforce gzip/brotli compressed-size checks at build time in `@takten/build` with contributor breakdown.
- **[Rapier singleton state on multi-tenant `workerd` isolates]** → `physics2d-rapier` shares a module-level wasm-bindgen instance across concurrent `App`s in one isolate. Mitigation: Recommend and test `physics2d-box2d` as the supported Workers physics backend and emit a build warning when a Worker bundle imports `@takten/physics2d-rapier`.
- **[Cloudflare D1 / R2 / KV semantics vs Postgres / Redis]** → D1 uses SQLite semantics (no `LISTEN/NOTIFY`, batch transactions instead of interactive multi-statement transactions) and KV is eventually consistent. Mitigation: Scope D1 adapter explicitly to SQLite dialect (`TaktenDbMeta.dialect = "sqlite"`) with compare-and-swap SQL statements for atomic saves, and document that KV is suitable only for non-CAS caching while D1 or Durable Object SQLite backs atomic account saves.
- **[`workerd` runtime parity testing in CI without Cloudflare network credentials]** → Real `workerd` verification should not depend on live Cloudflare deploys. Mitigation: Validate generated bundles and `WebAssembly.Module` instantiation locally via unit tests (strict dynamic-WASM-blocking harness simulating `workerd`) and optional local `wrangler`/`miniflare` smoke tests when available.

## Migration Plan

1. **Non-breaking additive rollout**: Existing `web`, `wechat`, `douyin`, `native`, `server`, `api`, and `game-server` targets remain 100% unchanged in behavior and output layout.
2. **Phase 1 (Static Web Games on Workers)**: Implement `targets.cloudflare`, `packageCloudflare` (`static` mode), `_headers`, `wrangler.jsonc`, `cloudflare.json`, and host-limit checks. Verify with `examples/lampwright` and `examples/tether`.
3. **Phase 2 (`workerd` WASM & Portable Server Core)**: Add `wasmModules`/`loadWasm` to `@takten/platform` + `@takten/platform/workers`, update `physics2d-box2d` for precompiled `WebAssembly.Module`, and migrate `@takten/server` portable modules off `"bun"` `CryptoHasher` / transitive `bun:sql`. Verify existing Bun server tests stay green with zero regressions.
4. **Phase 3 (Fullstack & Durable Objects)**: Implement `workerWasmImports` + `bundleCloudflareWorker` in `@takten/build` (`fullstack` and `worker` modes) and `@takten/server/cloudflare` (`createWorkerHandler`, `createRoomDurableObject`, D1/R2/KV adapters). Verify end-to-end with a fullstack test project and Box2D determinism test under a strict no-dynamic-WASM harness.
