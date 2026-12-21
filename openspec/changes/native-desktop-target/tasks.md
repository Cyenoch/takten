# Tasks

## 1. Completed Feasibility & Profiling Spikes

- [x] 1.1 Verify Bun 1.5 TS-to-AOT vs JS-to-AOT vs JIT on `examples/lampwright` (10,800 steps with `box2d.wasm`, identical checkpoint hashes and final hash `a459a6cf`).
- [x] 1.2 Verify pure-Rust `sdl3 0.23.0` + `wgpu 31.0.1` `cdylib` driven via single-call-per-frame `bun:ffi` running Takten's existing `batcher.wgsl.ts` at 120 Hz (`8.33 ms` median, `38.7 MB` unpacked / `~11 MB` zstd-19).

## 2. Bun AOT Hot-Path & Build Optimizations

- [x] 2.1 Optimize `transform.savePrevious` and `transform.propagate` in `packages/features/transform/src/index.ts` to read/write `world.columns(...)` typed arrays directly while preserving `Inherit2D` behavior and bitwise-identical state hashes.
- [x] 2.2 Re-run per-system JIT vs TS-to-AOT profiling on `examples/lampwright` (10,800 steps) and record updated `transform.savePrevious` / `transform.propagate` timings and hash parity (`a459a6cf`).
- [x] 2.3 Update `compileServerAot` in `packages/tools/build/src/bundle.ts` and `packages/tools/build/src/build.ts` to compile TypeScript sources directly with Bun AOT (preserving type info and in-memory `@project/*` resolution) and keep diagnostic source mapping tests passing.
- [x] 2.4 Audit and resolve remaining high-impact AOT `--explain` slow paths in `@takten/ecs`, `@takten/physics2d-box2d`, and `@takten/features/navigation` (including dynamic regex warnings in `packages/assets/src/imageSize.ts`).

## 3. Pure-Rust Native Host (`packages/native-host`)

- [x] 3.1 Create `packages/native-host` Rust workspace (`cdylib`, edition 2024, zero authored C/C++) pinning `sdl3`, `wgpu`, `pollster`, `bytemuck`, and a pure-Rust audio crate (`cpal` + decoder or `kira`/`rodio`).
- [x] 3.2 Implement flat zero-copy C ABI for window creation/teardown (safe drop order), display refresh / high-DPI queries, explicit GPU adapter failure reporting, and batched event ring buffer (keyboard, pointer, wheel, gamepad, IME, resize).
- [x] 3.3 Implement multi-texture/sampler sprite batching, render-target passes, dynamic uniform buffers, MSDF text shader pipeline, and post-processing passes over shared `.wgsl.ts` shaders.
- [x] 3.4 Implement pure-Rust audio mixer ABI (voices, looping, fades, music streaming, pause/resume/seek, bus gains, suspend).
- [x] 3.5 Add 3-OS CI build matrix producing SHA-256 verified `libtakten_native.{dylib,so,dll}` and `libSDL3` artifacts (matching repo digest-verification hygiene).

## 4. Native Runtime Backends

- [x] 4.1 Implement `@takten/platform/native` (`PlatformApi`: window lifecycle, uncapped `Fifo`/immediate frame loop, batched input/gamepad/IME, OS user-data `storage`, `fileStore`, asset loading, HTTP/WebSocket).
- [x] 4.2 Implement `@takten/render-native` (`RenderApi`: linear frame draw-list builder, zero-alloc typed-array submission, `drawnParts`, `screenshot`, `prepare`, explicit capability handling for browser-only APIs like `createCanvasTexture`).
- [x] 4.3 Implement `@takten/audio-native` (`AudioBackend` over the native host audio ABI).
- [x] 4.4 Ensure `tsconfig.games.json` and portable runtime packages exclude `bun:ffi` and Bun-only APIs; verify with `bun run typecheck` and `bun run workspace:check`.

## 5. Build Target & Packaging (`native`)

- [x] 5.1 Add `"native"` to `PLATFORM_TARGETS`/`TARGETS` in `packages/tools/host/src/project.ts` and update `@takten/cli` `build` flags to allow `--aot` for `native` while rejecting `web`/`wechat`/`douyin`.
- [x] 5.2 Add `native` bundling pipeline in `@takten/build` compiling TypeScript directly with Bun AOT (`--trim`, `--no-compile-function-source`) and failing explicitly if `pixi.js` or DOM-only modules appear in the dependency graph.
- [x] 5.3 Package standalone distributables per OS: ad-hoc signed `.app` bundle on macOS (`codesign --verify --deep --strict`), folder/archive on Windows and Linux with `@rpath` / relative shared library resolution.
- [x] 5.4 Run end-to-end verification on `examples/lampwright --target native`: verify boot, 120 Hz pacing, keyboard/pointer/gamepad/IME input, audio playback, clean quit, and bit-identical replay hashes against web and headless JIT.

## 6. Editor Playtest Integration (Follow-Up)

- [x] 6.1 Add an optional native playtest launcher hook in `@takten/desktop` / `@takten/editor` while keeping the editor UI on Electrobun.
