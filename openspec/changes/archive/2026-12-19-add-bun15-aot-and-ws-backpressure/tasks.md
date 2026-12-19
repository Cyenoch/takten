## 1. AOT server builds

- [x] 1.1 Add `compileServerAot` and `ServerAotCompileOptions` in `packages/tools/build/src/bundle.ts`, compiling the bundled entry with `Bun.build({ compile: { aot: true, outfile, autoloadDotenv: true } })`
- [x] 1.2 Map AOT warnings and compilation failures to source locations through a shared source-map helper that is not written to the output directory
- [x] 1.3 Add `ServerBuildOptions` and `aot` to `ServerBuildReport`; write `server`/`server.exe`, `server.json` with `aot: true` and `platform`, and leave the non-AOT path unchanged in `packages/tools/build/src/build.ts`
- [x] 1.4 Add the `--aot` flag to `takten build`, reject non-server targets with a usage error, and report `aot: true` in JSON and text output
- [x] 1.5 Document server builds and AOT limitations in `packages/tools/cli/README.md`
- [x] 1.6 Test: AOT compiles standalone executables for `server`, `api`, and `game-server`, loads `.env`, writes the manifest, maps failure diagnostics to project source, and keeps the previous output (`packages/tools/build/src/build.test.ts`)
- [x] 1.7 Test: real CLI emits all three standalone executables, maps failure diagnostics in `--json`, leaves no staging paths, and rejects `--aot` on non-server targets (`packages/tools/cli/tests/build.test.ts`)

## 2. WebSocket inbound backpressure

- [x] 2.1 Track per-connection pending inbound messages, reject frames above `maxInboundBacklog` with 1009 before dispatch, pause only after an actual enqueue reaches the high-water mark when both pause and resume exist, and resume once drained to one quarter of the limit (`packages/server/src/rpc/wsProtocol.ts`)
- [x] 2.2 Expose `maxInboundBacklog` on `TaktenRpcServerOptions` and export `DEFAULT_MAX_INBOUND_BACKLOG`
- [x] 2.3 Test: fake-socket batch cap and real WebSocket JSON/SchemaBinary all-Ping, mixed, held-backlog, oversized-frame, Echo, client-close, and pause-only cases preserve order and recover on Bun 1.5.0 and Hutch's Bun 1.4.4 (`packages/server/src/rpc/rpc.test.ts`, `packages/server/src/rpc/wsBackpressure.test.ts`)

## 3. Verification and review

- [x] 3.1 Run targeted tests under Bun 1.5.0 and Bun 1.4.4, `bun run check`, interleaved AOT/JIT benchmarks, and Linux AOT validation; persist logs for review
- [x] 3.2 Independent review of the change
- [x] 3.3 Archive this OpenSpec change after review passes
