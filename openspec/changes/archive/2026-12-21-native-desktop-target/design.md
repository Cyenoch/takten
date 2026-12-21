# Design

## Context

See `proposal.md` for motivation and scope. Two standalone prototypes validated this architecture on macOS arm64 (Apple M5 Pro, Bun `1.5.0`, Rust `1.98.1`, `sdl3 0.23.0` / SDL `3.4.22`, `wgpu 31.0.1`):

- **Simulation prototype (10,800 steps of `examples/lampwright` with `createBot` + `box2d.wasm`, 3 runs each)**:
  - JIT (`bun run`): `34.2 ms` ready, `1,022 ms` sim (`55.1 µs/step` median, `36.9–44.9 ms` max), `~340 MiB` MaxRSS, hash `a459a6cf`.
  - JS→AOT: `6.8 ms` ready, `2,163 ms` sim (`114.4 µs/step` median, `16.5–22.3 ms` max), `84 MB` binary, `~82.6 MiB` MaxRSS, hash `a459a6cf`.
  - TS→AOT: `7.0 ms` ready, `1,590 ms` sim (`97.8 µs/step` median, `15.5–19.6 ms` max), `90 MB` binary (`370,449` lines compiled in `1.06 s`), `~87.6 MiB` MaxRSS, hash `a459a6cf`.
  - TS→AOT + `--trim --no-compile-function-source`: `6.6 ms` ready, `1,582 ms` sim (`97.7 µs/step` median, `14.8–19.5 ms` max), `78 MB` binary, `~87.5 MiB` MaxRSS, hash `a459a6cf`.
- **Per-system AOT profile (`lampwright`, steps `200..10800`)**:
  - `update:foes.move`: `14.35 µs` (JIT) vs `26.84 µs` (AOT)
  - `last:transform.propagate`: `9.32 µs` (JIT) vs `19.19 µs` (AOT, **2.06×**)
  - `first:transform.savePrevious`: `0.53 µs` (JIT) vs `3.12 µs` (AOT, **5.89×**)
  - `physics:physics2d.step`: `7.29 µs` (JIT) vs `12.15 µs` (AOT)
  - `postUpdate:animation.animate`: `8.35 µs` (JIT) vs `11.36 µs` (AOT)
  - `update:hero.move`: `3.23 µs` (JIT) vs `5.46 µs` (AOT)
- **Rendering prototype (`1920×1080` HiDPI Metal, 5,000 animated textured quads, 240 frames, existing `batcher.wgsl.ts` shader verbatim)**:
  - `Fifo`: `116.1 fps`, `8.33 ms` median frame interval (`p95 10.50 ms`, `p99 12.96 ms`, `max 14.78 ms`), `117.6 µs` median JS quad-build time, `116 MiB` MaxRSS.
  - `Immediate`: `194.6 fps` avg, `2.76 ms` median frame interval, `123 ms` warm init.
  - Size (render driver + host, no `pixi.js` / `effect`): `32 MB` Bun AOT `--trim` + `4.3 MB` Rust `cdylib` (stripped) + `2.4 MB` `libSDL3.0.dylib` = **`38.7 MB` unpacked / `~11 MB` `zstd -19`**.

## Goals / Non-Goals

**Goals:**

- Ship WebView-free native desktop game executables across macOS, Windows, and Linux with zero authored C/C++.
- Reuse Takten's existing ECS, `box2d.wasm`, assets, and `.wgsl.ts` shaders through clean contract-separated backends.
- Preserve Bun 1.5 TypeScript types in AOT compilation and eliminate avoidable AOT slow paths in hot simulation loops.
- Keep desktop builds reproducible with pinned SHA-256 digests for prebuilt native host binaries and ad-hoc signing on macOS (no paid certificates).

**Non-Goals:**

- Replacing Electrobun for `@takten/editor` or `@takten/desktop` authoring UI (the editor stays on Electrobun).
- Using Electrobun `GpuWindow` or `BrowserWindow` as a game runtime.
- Introducing `bun:ffi` or Bun APIs into portable runtime packages (`@takten/core`, `@takten/ecs`, `@takten/features/*`, `tsconfig.games.json`).
- Removing or regressing `web`, `wechat`, or `douyin` targets.

## Decisions

1. **Pure-Rust native host (`packages/native-host`) over C/C++ or Electrobun `GpuWindow`**
   - Rationale: Zero authored C/C++; `sdl3 0.23.0` supplies cross-platform windows (macOS, Windows, Linux Wayland/X11), high-DPI sizing, keyboard/mouse/wheel/gamepad/IME, clipboard, and OS paths; `wgpu 31.0.1` executes Takten's existing `.wgsl.ts` shaders directly via Naga on Metal/DX12/Vulkan; a pure-Rust audio crate (`cpal` + decoder or `kira`/`rodio`) supplies low-latency mixing.
   - Alternative rejected: Electrobun `GpuWindow` pins Bun `1.4.4`, blocks the Bun worker on `surfaceAcquire/Present`, omits cross-platform pointer/wheel/gamepad/audio/Linux IME, has silent Vulkan failures, and lacks AOT build flags.
   - Alternative rejected: Hand-authored C/C++ shim over `SDL3` + `wgpu-native` violates the project's no-C/C++ authoring preference and requires manual `webgpu.h` lifetime management.

2. **Flat batched `bun:ffi` ABI with caller-owned typed arrays**
   - Rationale: Crossing `bun:ffi` per draw call or per entity destroys frame budgets. The Rust `cdylib` exports coarse operations (`tn_init`, `tn_poll_events`, `tn_window_info`, `tn_upload_texture`, `tn_submit_frame`, `tn_audio_*`, `tn_free`). JS writes uniforms, vertices, indices, and commands into preallocated Arena-like typed arrays and crosses FFI once per frame.
   - Note: `Host` struct field order drops `surface` before `window` and `window` before `_sdl` to guarantee safe teardown.

3. **Keep `DisplayHandle` owned in `wgpu 31.0.1` `InstanceDescriptor` and do not trust `display_mode().refresh_rate` for ProMotion throttling**
   - Rationale: `wgpu 31.0.1` requires a `'static` `DisplayHandle` in `InstanceDescriptor::new_with_display_handle` (plus `Queue::present(frame)`, `SurfaceColorSpace::Srgb`, `apply_limit_buckets`, `texture_binding_view_dimension`). On macOS ProMotion, SDL3's `display_mode().refresh_rate` reports `60.0 Hz` while Metal `Fifo` runs at `120 Hz` (`8.33 ms`). Frame pacing follows `Fifo` presentation directly (or `Immediate`/`Mailbox` when requested) without capping simulation or display loops at 60 Hz.

4. **Type-preserving Bun 1.5 AOT (`compile: { aot: true }`)**
   - Rationale: Compiling TypeScript directly instead of lowering to JS first gave a 26.5% simulation speedup in the prototype (`1,590 ms` vs `2,163 ms`). For `native` builds, `--trim` and `--no-compile-function-source` are enabled, and `pixi.js` (whose `new Function()` blocks trimming) is forbidden from the dependency graph.
   - For server targets (`server`, `api`, `game-server`), `compileServerAot` passes `entryPath`, in-memory `files`, `engineResolver`, `toolsEffect`, and `define` directly to `Bun.build({ compile: { aot: true } })`, mapping diagnostics back to project source paths.

5. **Direct typed-array column access in AOT-sensitive hot loops**
   - Rationale: Prototype profiling showed `transform.savePrevious` was 5.89× slower under AOT (`0.53 → 3.12 µs`) and `transform.propagate` was 2.06× slower (`9.32 → 19.19 µs`) due to dynamic `Object.defineProperty` cursor getters/setters and per-entity `world.read`/`world.mutate` closures. Reading and writing `world.columns(...)` typed arrays directly keeps Arena layout, snapshot bytes, and `stateHash()` identical while avoiding dynamic property dispatch. `Inherit2D` entities retain their existing `parentSeenBy` helper path.
   - Note: An isolated test stripping `Object.defineProperty` from `effect/dist/internal/record.js` recovered only ~1.2% (`97.8 → 96.6 µs`), confirming that direct column access—not patching third-party dependencies—is the high-leverage fix.

6. **Package ownership and runtime target separation**
   - `packages/native-host`: Rust workspace building `libtakten_native.{dylib,so,dll}` (no JS runtime code).
   - `packages/platform/src/native.ts` (`@takten/platform/native`): `PlatformApi` implementation calling `bun:ffi` (excluded from `tsconfig.games.json`).
   - `packages/backends/render-native`: `RenderApi` implementation consuming `@takten/render` and shared `.wgsl.ts` modules.
   - `packages/backends/audio-native`: `AudioBackend` implementation over `packages/native-host` audio API.
   - `packages/tools/host`, `packages/tools/build`, `packages/tools/cli`: `native` target registration, graph guards, TS-to-AOT compilation, and per-OS packaging.
   - `@takten/editor` / `@takten/desktop`: Remain on Electrobun.

## Risks / Trade-offs

- **Bun 1.5 `--aot` is marked EXPERIMENTAL** → Gate native release builds behind deterministic replay hash verification (comparing JIT vs AOT checkpoints on CI) and keep `web` / server JS bundle targets unchanged as stable defaults.
- **No browser Canvas2D text rasterizer in native mode** → Rely on Takten's existing MSDF (`msdf.wgsl.ts`) and bitmap glyph atlas pipeline; add offline or pure-Rust glyph rasterization (`fontdue` / `cosmic-text`) only when dynamic runtime text requires missing glyphs.
- **`bun build --compile --aot` cannot inline dynamic libraries** → Ship `libtakten_native.{dylib,so,dll}` and `libSDL3` alongside the executable (inside `Contents/MacOS/` for macOS `.app` bundles with `@rpath` / `@executable_path` load paths), verified by SHA-256 digests.
- **Cross-compilation limits** → Build each OS target natively in a 3-OS CI matrix (macOS arm64/x64, Windows x64, Linux x64/arm64).
- **Text/IME and Vulkan driver variance on Linux** → Validate Vulkan adapter selection and fail explicitly on missing drivers; verify Wayland/X11 SDL3 event delivery on CI/VM.
- **Effect & LogTape dynamic imports limit `--trim`** → Track trimmed binary size as a build metric; keep `pixi.js` strictly excluded from `native` builds so `new Function()` never blocks trimming.

## Migration Plan

1. Keep existing `web`, `wechat`, `douyin`, and Electrobun editor flows intact while landing optimizations and the new `native` target incrementally.
2. Land AOT hot-path optimizations (`@takten/transform`, `compileServerAot` TS-direct compilation) first with regression tests and replay hash verification.
3. Add `packages/native-host`, `@takten/platform/native`, `@takten/render-native`, `@takten/audio-native`, and `takten build --target native` behind explicit target selection.
4. Once `native` passes visual, audio, input, and determinism parity checks across macOS, Windows, and Linux, wire the editor's playtest runner to optionally launch the native executable directly.
