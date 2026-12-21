# Proposal

## Why

Takten games currently package static web clients (`dist/web/`) separately from Bun-only server processes (`@takten/server` using `Bun.serve`, `bun:sql`, `CryptoHasher`, and `@effect/platform-bun`), requiring teams to hand-maintain Cloudflare Wrangler configuration, cache headers, and custom runtime shims whenever deploying to Cloudflare Workers. Meanwhile, running headless simulation or authoritative rooms on Cloudflare's `workerd` V8 isolate runtime is blocked by two hard runtime constraints: `headlessPlatform.loadWasm` dynamically compiles raw WASM bytes via `WebAssembly.instantiate(bytes)` (which `workerd` rejects with `CompileError: Wasm code generation disallowed by embedder`), and `@takten/server` pulls Bun-only modules transitively even into its HTTP, RPC, and room-transport layers.

Adding a first-class `cloudflare` target unlocks single-command packaging and edge deployment for pure web games (via Workers Static Assets with zero Worker CPU invocations), fullstack web games with same-origin Effect `HttpApi` / `effect/rpc` / Durable Object authoritative rooms, and headless edge backends serving mini-game or native desktop clients.

## What Changes

- **New `cloudflare` build target in `@takten/tools-host`, `@takten/build`, and `@takten/cli`**:
  - Adds `"cloudflare"` to `TARGETS` with `platformOf("cloudflare") === "web"` so client code reuses `*.web.ts`, `import.meta.env.PLATFORM === "web"`, and web asset/atlas/image/audio pipelines without duplicating client configuration.
  - Adds `targets.cloudflare` configuration in `takten.json` (`name`, `compatibilityDate`, `compatibilityFlags`, `mode: "auto" | "static" | "fullstack" | "worker"`, `plan: "free" | "paid"`, `notFoundHandling`, `coopCoep`, and non-secret `bindings` declarations) plus `server.workerEntry` for Worker server entry points.
  - Packages three modes into `dist/cloudflare/` with atomic staging (`cloudflare.json` as the build marker):
    - **`static`**: Stages the web client bundle into `dist/cloudflare/public/`, emits `public/_headers` (immutable caching for content-hashed `/code/*`, `/assets/*`, `/subpackages/*`, `no-cache` for HTML, security headers, optional COOP/COEP), and generates a static-assets-only `wrangler.jsonc`.
    - **`fullstack`**: Packages both `dist/cloudflare/public/` and the Worker ESM bundle `dist/cloudflare/worker.js` (plus static `.wasm` modules alongside it), generating `wrangler.jsonc` with `main`, `assets` (`binding: "ASSETS"`, `run_worker_first` scoped to `[apiPrefix/*, rpcPrefix/*, wsPrefix/*, /healthz]`), and declared Durable Objects / D1 / R2 / KV bindings.
    - **`worker`**: Packages only the Worker ESM bundle, static `.wasm` modules, and `wrangler.jsonc` for headless edge APIs and authoritative rooms serving WeChat/Douyin Mini Game or native desktop clients.
  - Adds Cloudflare host-limit build checks enforcing the 25 MiB per-static-asset ceiling, plan-tier static asset count ceiling (20,000 Free / 100,000 Paid), and compressed Worker script + WASM bundle ceiling (3 MiB Free / 10 MiB Paid), while rejecting Bun-only and Node-only runtime imports in Worker bundles.
- **Precompiled `WebAssembly.Module` support in `@takten/platform` and `@takten/physics2d-box2d`**:
  - Extends `HeadlessOptions` in `@takten/platform/headless` with precompiled `wasmModules` and a custom `loadWasm` hook, and exposes `@takten/platform/workers` (`workersPlatform`) implementing `PlatformApi` cleanly on Web Standards for `workerd` isolates without `bun:*` or `node:*` imports.
  - Ensures Worker bundling keeps `.wasm` imports as static ES imports (`import box2dWasm from "./wasm/box2d.wasm"`) rather than runtime byte arrays, enabling `WebAssembly.instantiate(module, imports)` on `workerd` with Box2D 3.2 (`box2d.wasm`, ~100 KiB brotli, per-`App` isolated instances, 4 WASI stubs).
  - Exports `backendOn` and `IMPORTS` (or accepts precompiled `WebAssembly.Module`) cleanly in `@takten/physics2d-box2d` while documenting Rapier's module-global singleton and size caveats on `workerd`.
- **Portable `@takten/server` core and new `@takten/server/cloudflare` runtime adapter**:
  - Replaces Bun-only `CryptoHasher` usage in shared `@takten/server` auth, ticket, idempotency, and RPC modules with Web Crypto (`crypto.subtle` / `crypto.getRandomValues`) and breaks the transitive `bun:sql` import in `packages/server/src/rpc/streamLease.ts`, keeping Bun adapters (`Bun.serve`, `bun:sql`, `bun:sqlite`, `Bun.file`, `@effect/platform-bun`) strictly in Bun-specific entry modules.
  - Adds `@takten/server/cloudflare` providing:
    - `createWorkerHandler(...)` returning a standard Cloudflare Module Worker `ExportedHandler` composing Effect `HttpRouter.toWebHandler`, Effect `RpcServer` HTTP/WS handlers, `env.ASSETS.fetch(request)` static fallback, and room WebSocket routing to Durable Object stubs.
    - `createRoomDurableObject(...)` hosting deterministic headless Takten rooms inside Cloudflare Durable Objects by adapting Cloudflare `WebSocketPair` and WebSocket Hibernation (`acceptWebSocket`, `webSocketMessage`, `webSocketClose`, `webSocketError`) to `@takten/server`'s existing `ServerWsTransport` (`ServerSocketLike`), with explicit active-match stepping, idle hibernation, and memory/rollback guardrails.
    - Scoped Effect `Layer` adapters for Cloudflare bindings matching existing `@takten/server` contracts: D1 (`SqlClient` / `TaktenDbMeta`), R2 (`S3StorageDriver`), and KV (`KeyValueStore`).

## Capabilities

### New Capabilities

- `module-cloudflare-workers`: Cloudflare Workers deployment packaging (`wrangler.jsonc`, `_headers`, `cloudflare.json`), `workerd`-compatible `PlatformApi` and precompiled `WebAssembly.Module` instantiation, and `@takten/server/cloudflare` adapters for Effect `HttpApi`/`RpcServer`, Durable Object authoritative rooms with WebSocket Hibernation, and Cloudflare D1/R2/KV bindings.

### Modified Capabilities

- `module-build-packaging`: Adds the `cloudflare` build target (`platformOf("cloudflare") === "web"`), supports `static`, `fullstack`, and `worker` modes with `targets.cloudflare` and `server.workerEntry`, emits static `.wasm` ES module imports for `workerd` bundles, and enforces Cloudflare Workers static-asset and compressed-bundle limits.
- `module-server-rpc-storage`: Requires portable `@takten/server` core modules (HTTP helpers, auth/ticket signing, RPC protocol, room state, `ServerWsTransport`) to avoid Bun-only runtime imports so Effect HTTP APIs, RPC, and authoritative rooms execute on both Bun and Cloudflare Workers runtimes.

## Impact

- **Modified packages**:
  - `packages/tools/host` (`TARGETS`, `platformOf`, `takten.json` schema for `targets.cloudflare` and `server.workerEntry`).
  - `packages/tools/build` (`cloudflare.ts` packager, Worker ESM + static `.wasm` bundler, Cloudflare host-limit & import checks, `output.ts` `cloudflare.json` marker).
  - `packages/tools/cli` (`takten build --target cloudflare`, rejecting `--aot` for `cloudflare`).
  - `packages/platform` (`HeadlessOptions` `wasmModules`/`loadWasm`, new `@takten/platform/workers` subpath export compatible with `tsconfig.games.json`).
  - `packages/backends/physics2d-box2d` (precompiled `WebAssembly.Module` instantiation support compatible with `workerd`).
  - `packages/server` (Web Crypto migration in portable core, breaking transitive `bun` imports in `rpc/streamLease.ts`, new `@takten/server/cloudflare` subpath export with Worker handler, Durable Object room host, and D1/R2/KV adapters).
- **Dependencies & runtime boundaries**:
  - Zero runtime dependency on `wrangler` or `@cloudflare/workers-types` inside portable game packages (`tsconfig.games.json` remains `types: []` and strictly `ES2022`).
  - Structural TypeScript interfaces for Cloudflare Worker `ExportedHandler`, `DurableObjectState`, `WebSocket`, `Fetcher`, `D1Database`, `R2Bucket`, and `KVNamespace` keep `@takten/server/cloudflare` decoupled from global type pollution while remaining 100% type-safe with Wrangler projects.
  - All secrets (signing keys, D1/R2 credentials, API tokens) remain runtime Worker secrets/env bindings and are never written into `takten.json`, `wrangler.jsonc`, or `dist/cloudflare/`.
