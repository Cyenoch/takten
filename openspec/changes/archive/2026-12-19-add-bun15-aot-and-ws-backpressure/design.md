## Context

`takten build --target server|api|game-server` bundles the configured entry in memory (including `@project/*` virtual modules, authored documents, and project plugins) and writes `server.js` plus a `server.json` manifest. Bun 1.5 adds `bun compile`/`Bun.build({ compile: { aot: true } })`, which compiles JavaScript or TypeScript ahead of time into a standalone executable with no JIT and no Bun install needed on the target machine. Bun's docs and CLI still label AOT compilation experimental, so the build keeps it opt-in.

`makeBunWsRpcProtocol` currently offers every inbound WebSocket message to an Effect queue and dispatches them from a worker fiber. A fast client can outpace dispatch, and the queue has no transport-level backpressure. Bun 1.5 improves `ws.pause()`/`ws.resume()`, which stops reading from the socket so the peer sees TCP backpressure.

## Goals / Non-Goals

**Goals:** opt-in AOT server builds with real cold-start, memory, and bundle-size gains; unchanged default JS bundle behavior; explicit manifest and CLI semantics; real inbound backpressure on Bun RPC sockets with no behavior change for plain sockets.

**Non-Goals:** replacing the default server build with AOT; AOT for the CLI, editor, or Electrobun/Hutch desktop shell; `--trim` or shared-runtime (`--no-compile-runtime`) output by default; embedding project sources, assets, or unbundled dynamic imports; changing browser or mini-game delivery; changing npm package contents.

## Decisions

### AOT compiles the existing in-memory bundle

`build.runServer` already produces a single bundled entry (`bundleServer`) that resolves virtual modules and project plugins without writing `.takten/` files. `compileServerAot` feeds those bytes to `Bun.build({ files, compile: { aot: true, outfile, autoloadDotenv: true } })` under a virtual entry path. This preserves the existing module-resolution contract instead of asking `bun compile` to rediscover project plugins from disk. Because the input is already JavaScript, Bun compiles it without TypeScript types or type-driven optimizations and does not type-check it; `takten check` remains the type gate.

### Runtime configuration is explicit

The executable opts into `autoloadDotenv: true` so `.env` in its working directory matches the default server workflow. It does not enable `autoloadBunfig`: Bun defaults `bunfig.toml` autoloading off for AOT, and `bunfig.toml` `preload` additionally needs `compile-inspector`, which makes the executable larger, slower, and attachable by a debugger. Servers that depend on `bunfig.toml` runtime setup should import that setup from their entry or stay on the JavaScript bundle.

### Per-platform executable, no trim or shared runtime by default

AOT executables can only be built for the current platform and architecture; the manifest records `platform` as `${process.platform}-${process.arch}` and names the artifact `server` or `server.exe`. In measurements on the `fullstack-rpc` template, `--trim` reduced the binary by about 8% while adding dynamic-code pruning risk, and `--no-compile-runtime` required a matching Bun version on the target. Neither is enabled by default.

### AOT diagnostics use the bundle source map

Bun 1.5 reports AOT warnings and failures (for example `TS100058` from Effect's dynamic regex construction or `TS100014` for changing built-in objects) against bundled positions. When `options.aot` is set, `bundleServer` enables source maps and one shared mapper resolves positions back to original files through `node:module` `SourceMap`, for both returned warnings and thrown `ProblemError` diagnostics. The map is used only for diagnostics and is not written next to the executable.

### Inbound backpressure uses socket pause/resume

`maxInboundBacklog` (clamped to at least 1, default 128) is a soft high-water mark measured in queued messages. A single WebSocket frame can decode to a JSON array or a SchemaBinary multi-message batch, so the protocol rejects any frame carrying more than `maxInboundBacklog` messages with close code `1009` before validating or dispatching any of them. For valid messages, only envelopes actually offered to the inbound queue increment the backlog; synchronous `Ping` handling replies with `Pong` without queueing and never pauses. The socket is paused only after a queued message reaches the high-water mark and only when both `pause` and `resume` are functions, so every paused connection has queued work that the dispatcher drains and resumes at or below one quarter of the limit (at least 1). Bun's `pause()` stops new socket reads while frames already read by the transport may still arrive; such already-decoded frames are accepted within the per-frame cap and drained in order, so the high-water mark is soft rather than a hard queue bound. `pause`/`resume` are optional on `BunRpcSocketLike`, and sockets without a complete pause/resume pair keep dispatching without pausing.

## Risks / Trade-offs

- AOT executables do not embed files read by path or unbundled dynamic imports; the CLI documentation and manifest make the per-platform constraint explicit.
- Trimming and shared-runtime executables are smaller but add runtime requirements or pruning risk; they stay opt-in via direct Bun flags until a consumer needs them.
- The high-water mark is soft: already-read frames may temporarily push queued work above it, while the per-frame cap still rejects a single frame above the limit. Pausing only after an enqueue guarantees the dispatcher has a wakeup that drains the queue and resumes, and requiring both `pause` and `resume` prevents a socket from being stranded by an incomplete backpressure implementation.
- Bun AOT requires the build machine to match the deploy platform; cross-compilation remains outside this change.
