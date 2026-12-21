# Cloudflare Workers Target & Runtime

## Purpose

Takten packages games for Cloudflare Workers Static Assets and runs deterministic headless simulation, Effect HTTP APIs, Effect RPC endpoints, and authoritative Durable Object rooms on Cloudflare's `workerd` runtime without Bun-only dependencies or dynamic WebAssembly compilation.

## Requirements

### Requirement: Cloudflare Workers deployment bundle layout

A `cloudflare` build SHALL emit a self-contained Wrangler-ready output directory containing `wrangler.jsonc`, a Takten build manifest `cloudflare.json`, and mode-appropriate artifacts (`public/` for `static` and `fullstack`, `worker.js` and static `.wasm` modules for `fullstack` and `worker`). Secrets and credentials MUST NOT be written into `wrangler.jsonc`, `cloudflare.json`, or any static asset file.

#### Scenario: Package a pure web game for Cloudflare Workers Static Assets

- **GIVEN** a Takten project with no `server.workerEntry` and default `targets.cloudflare` settings
- **WHEN** `takten build --target cloudflare` runs
- **THEN** the output directory contains `wrangler.jsonc` without a `main` script, `cloudflare.json` recording `mode: "static"`, `public/index.html`, content-hashed `public/code/*`, `public/assets/*`, and `public/_headers`
- **AND** `public/_headers` sets `Cache-Control: public, max-age=31536000, immutable` on `/code/*`, `/assets/*`, and `/subpackages/*`, sets `Cache-Control: no-cache` on `/index.html` and `/`, and includes `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`

#### Scenario: Package a fullstack game with Workers Static Assets and a Worker entry

- **GIVEN** a Takten project declaring `server.workerEntry` with `apiPrefix: "/api"`, `rpcPrefix: "/rpc"`, and `wsPrefix: "/rooms"`
- **WHEN** `takten build --target cloudflare` runs
- **THEN** the output directory contains `public/` with the web client bundle, `worker.js` compiled for `workerd`, and `wrangler.jsonc` setting `main: "./worker.js"`, `assets.directory: "./public"`, `assets.binding: "ASSETS"`, and `assets.run_worker_first` scoped to `["/api", "/api/*", "/rpc", "/rpc/*", "/rooms", "/rooms/*", "/healthz"]`
- **AND** `cloudflare.json` records `mode: "fullstack"` and excludes all secret environment values

#### Scenario: Package a headless Worker backend without client static assets

- **GIVEN** a Takten project declaring `server.workerEntry` and `targets.cloudflare.mode: "worker"`
- **WHEN** `takten build --target cloudflare` runs
- **THEN** the output directory contains `worker.js`, any required static `.wasm` modules, `wrangler.jsonc` without an `assets` block, and `cloudflare.json` recording `mode: "worker"`
- **AND** no client `public/` directory is emitted

#### Scenario: Reject `worker` mode when no Worker entry is configured

- **GIVEN** a Takten project without `server.workerEntry`
- **WHEN** `targets.cloudflare.mode` is set to `"worker"` or `"fullstack"` and `takten build --target cloudflare` runs
- **THEN** the build fails explicitly with a configuration error naming `server.workerEntry` and leaves previous output untouched

### Requirement: Precompiled WebAssembly instantiation on `workerd`

`@takten/platform` SHALL support precompiled `WebAssembly.Module` instantiation in `headlessPlatform` and `@takten/platform/workers` so `loadWasm` instantiates statically imported modules without dynamic byte compilation. `@takten/physics2d-box2d` SHALL run deterministically on `workerd` with per-`App` isolated instances matching headless Bun step hashes bit-for-bit.

#### Scenario: Instantiate Box2D from a precompiled `WebAssembly.Module` without dynamic compilation

- **GIVEN** a `workerd`-compatible environment where `WebAssembly.compile` and byte-buffer `WebAssembly.instantiate(ArrayBufferView)` throw `CompileError`
- **WHEN** a headless `App` with `box2dPhysics2d()` boots on `workersPlatform` (or `headlessPlatform`) configured with a precompiled `box2d.wasm` `WebAssembly.Module` and steps 600 simulation ticks
- **THEN** `platform.loadWasm` instantiates the module directly without dynamic byte compilation
- **AND** the resulting ECS world state hash matches the hash from a standard Bun headless run with the same seed and inputs bit-for-bit

#### Scenario: Fail explicitly when a requested WASM module is missing on `workerd`

- **GIVEN** a `workersPlatform` instance without a precompiled module registered for `"wasm/missing.wasm"`
- **WHEN** a plugin calls `platform.loadWasm("wasm/missing.wasm")`
- **THEN** the effect fails with a `WasmError` naming the missing module path rather than attempting disallowed dynamic compilation

### Requirement: Cloudflare Worker HTTP, RPC, and asset routing adapter

`@takten/server/cloudflare` SHALL provide a Module Worker fetch handler adapter that serves Effect `HttpApi` routes, Effect `RpcServer` HTTP/WebSocket endpoints, health checks, Durable Object room upgrades, and fallback static assets through `env.ASSETS.fetch(request)` using standard Web Request/Response APIs and Effect `Scope` resource cleanup.

#### Scenario: Route API, health, room upgrade, and static fallback requests in one Worker

- **GIVEN** a Cloudflare Worker created with `@takten/server/cloudflare` binding an Effect `HttpApi` layer, a room Durable Object namespace at `/rooms`, and an `ASSETS` fetcher
- **WHEN** the Worker receives `GET /healthz`, an authenticated `POST /api/...` request, a WebSocket upgrade to `/rooms/<roomId>`, and `GET /`
- **THEN** `/healthz` returns readiness JSON with `Cache-Control: no-store`, `/api/...` executes the Effect HTTP handler and returns its typed response, `/rooms/<roomId>` forwards the upgrade to the room's Durable Object stub, and `/` falls through to `env.ASSETS.fetch(request)`

### Requirement: Authoritative rooms on Cloudflare Durable Objects

`@takten/server/cloudflare` SHALL provide a Durable Object room host adapter that runs a deterministic headless Takten `App` per room, enforces authenticated seat tickets at the WebSocket upgrade boundary, bridges Cloudflare WebSockets (including WebSocket Hibernation callbacks) to `ServerWsTransport` with bounded queues and backpressure, steps active matches deterministically, and releases timers and idle resources when all seats disconnect.

#### Scenario: Authenticate, step, reconnect, and idle-release a Durable Object room

- **GIVEN** a Durable Object room host configured with a ticket secret and a deterministic game `buildApp`
- **WHEN** an unauthenticated upgrade attempts to join, followed by two authenticated players joining, sending inputs across 120 simulation steps, one player reconnecting with a valid ticket, and finally both players disconnecting
- **THEN** the unauthenticated upgrade is rejected before entering the room, both authorized players step in lockstep/authoritative sync on their assigned seats, the reconnect recovers the exact authorized seat without duplicating it, and after all sockets close the active step loop stops and room resources are released cleanly

### Requirement: Scoped Cloudflare persistence and storage adapters

`@takten/server/cloudflare` SHALL provide scoped Effect `Layer` adapters for Cloudflare D1 (implementing `SqlClient` and `TaktenDbMeta` with SQLite dialect), Cloudflare R2 (implementing `S3StorageDriver`), and Cloudflare KV (implementing `KeyValueStore`) so existing `@takten/server` services and game repositories run without rewriting business logic.

#### Scenario: Run account-bound compare-and-swap saves against Cloudflare storage bindings

- **GIVEN** a game storage service wired with `@takten/server/cloudflare` D1, R2, or KV layers
- **WHEN** two concurrent writes target the same account slot with the same expected revision
- **THEN** exactly one write succeeds with the incremented revision and the conflicting writer receives the current revision error without overwriting stored data
