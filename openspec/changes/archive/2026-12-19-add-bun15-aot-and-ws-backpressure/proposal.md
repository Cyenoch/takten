## Why

Bun 1.5 ships an ahead-of-time compiler (still marked experimental in Bun's docs and CLI) and WebSocket `pause()`/`resume()` backpressure. Takten's server targets currently always deliver a JavaScript bundle that needs Bun installed and JIT-compiles on every start, and the Bun RPC protocol enqueues inbound messages without telling the socket to stop reading when a client outpaces dispatch. On the `fullstack-rpc` server template, AOT cuts cold start and memory substantially, and bounded inbound queues need real transport backpressure and a per-frame message cap to stay bounded under load.

## What Changes

- Add `--aot` to `takten build` for the `server`, `api`, and `game-server` targets. It compiles the already bundled server JavaScript with `Bun.build({ compile: { aot: true, outfile, autoloadDotenv: true } })` into an executable for the build platform (`server`, or `server.exe` on Windows). The bundled JavaScript has no TypeScript types, so `takten check` remains the type-checking gate.
- Record `aot: true` and `platform` in `server.json` and point `script` at the executable. The executable loads `.env` from its working directory, keeps `NODE_ENV` at `production` from build time, and does not autoload `bunfig.toml` by default.
- Keep the default JavaScript bundle output and manifest unchanged when `--aot` is omitted, and keep npm packages free of native executables.
- Map AOT compiler warnings and compilation failures back to source locations through the bundle source map, without leaving staging paths in diagnostics.
- Reject `--aot` for non-server targets with the CLI usage exit code.
- Apply a soft per-connection inbound message high-water mark: reject a single frame that decodes to more than `maxInboundBacklog` messages (default 128) with close code 1009 before dispatch, pause only after an actually queued message reaches the high-water mark on sockets exposing both `pause` and `resume`, and resume after draining to one quarter of the limit. Already-read frames may temporarily exceed the high-water mark and are drained in order; Ping-only frames never pause.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-build-packaging`: server builds gain an opt-in platform-native AOT executable while preserving the default JavaScript bundle contract.
- `module-server-rpc-storage`: Bun RPC WebSocket connections apply real inbound transport backpressure instead of unbounded queuing.

## Impact

- `packages/tools/build/src/bundle.ts`, `packages/tools/build/src/build.ts`, `packages/tools/build/src/index.ts`
- `packages/tools/cli/src/commands/build.ts`, `packages/tools/cli/README.md`
- `packages/server/src/rpc/wsProtocol.ts`, `packages/server/src/rpc/server.ts`, `packages/server/src/rpc/index.ts`
- Tests in `packages/tools/build/src/build.test.ts`, `packages/tools/cli/tests/build.test.ts`, `packages/server/src/rpc/rpc.test.ts`, and `packages/server/src/rpc/wsBackpressure.test.ts`
- No change to browser or mini-game targets, the default server build output, or published npm package contents.
