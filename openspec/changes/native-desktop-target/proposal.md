# Proposal

## Why

Shipping desktop games inside a WebView shell adds browser memory overhead, caps macOS `requestAnimationFrame` at 60 Hz, omits native gamepad/input fidelity, and prevents Bun 1.5 ahead-of-time (AOT) compilation from accelerating gameplay code. Verified prototypes on Apple M5 Pro show that pairing Bun 1.5 TS-to-AOT (`--trim --no-compile-function-source`) with a pure-Rust `sdl3` + `wgpu` native host (`cdylib` via `bun:ffi`, zero WebView, zero authored C/C++) executes Takten's existing WGSL batch shader at a steady 120 Hz (`8.33 ms` median, `14.78 ms` max), cuts unpacked bundle size from ~98 MB to ~38.7 MB (~11 MB zstd-19 compressed), reduces peak OS memory by ~74% (`340 MiB` → `87.5 MiB` on `lampwright` simulation), and preserves bit-identical `box2d.wasm` determinism across all 10,800 steps.

The editor remains on Electrobun because it is a UI-heavy authoring tool; games move to the dedicated native desktop target while reusing the exact same ECS, deterministic simulation, assets, and WGSL shaders.

## What Changes

- **New pure-Rust native desktop host (`packages/native-host`)**: A single `cdylib` (`libtakten_native.{dylib,so,dll}`) built with Rust (`sdl3` + `wgpu` + pure-Rust audio crate, zero authored C/C++), exposing a flat zero-copy C ABI for window lifecycle, uncapped high-refresh presentation, batched event ring buffer (keyboard, mouse, wheel, gamepad, IME), texture upload, per-frame linear draw-list submission, and low-latency audio mixing.
- **New native runtime backends**:
  - `@takten/platform/native` implementing `PlatformApi` over the native host (window, uncapped display-driven frame loop, input/gamepad/IME, OS user-data storage, file loading).
  - `@takten/render-native` implementing `RenderApi` over `wgpu` via one batched FFI submission per frame, consuming Takten's existing `.wgsl.ts` shaders directly through Naga (Metal / DX12 / Vulkan) with no browser or `pixi.js` dependency.
  - `@takten/audio-native` implementing `AudioBackend` over the native host's pure-Rust audio engine.
- **New `native` build target in `@takten/build` and `@takten/cli`**:
  - Adds `"native"` to `PLATFORM_TARGETS` (strictly disallowing `pixi.js`, DOM globals, and WebView shells).
  - Compiles game TypeScript directly with Bun 1.5 `compile: { aot: true }` + `--trim` + `--no-compile-function-source` (preserving TypeScript types for AOT optimization instead of downgrading to JS first).
  - Packages the executable, `libtakten_native` shared library, runtime dependencies (such as `libSDL3`), and game assets into per-OS distributables (ad-hoc signed `.app` on macOS, unsigned folder/archive on Windows and Linux).
- **Type-preserving AOT for server targets**: Updates `compileServerAot` so `server`, `api`, and `game-server` `--aot` builds compile directly from TypeScript sources with in-memory `@project/*` modules rather than double-bundling to JS first (measured 26.5% faster simulation under Bun 1.5 AOT).
- **AOT hot-path optimization for ECS simulation**: Replaces dynamic `Object.defineProperty` cursor getter/setter hot loops and closure-heavy `world.read`/`world.mutate` calls in core simulation hot paths (starting with `@takten/transform`'s `transform.savePrevious` and `transform.propagate`) with direct typed-array column accesses from `world.columns(...)`, eliminating Bun AOT slow-path shape checks while preserving bit-identical simulation hashes.
- **Editor integration boundary**: `@takten/editor` and `@takten/desktop` stay on Electrobun for authoring UI; a future playtest seam can launch the compiled native host process directly without embedding a WebView for gameplay.

## Capabilities

### New Capabilities

- `module-native-desktop`: Pure-Rust native desktop game host (`sdl3` + `wgpu` + pure-Rust audio), flat batched `bun:ffi` ABI, `@takten/platform/native`, `@takten/render-native`, `@takten/audio-native`, and standalone macOS/Windows/Linux game packaging without WebView.

### Modified Capabilities

- `module-build-packaging`: Adds the `native` client build target, mandates type-preserving Bun AOT compilation (`--trim`, `--no-compile-function-source`) for native games and server executables, and enforces exclusion of `pixi.js`/DOM/WebView from native builds.
- `system-ecs-determinism`: Requires bit-identical simulation state hashes across Bun JIT and Bun AOT (including `box2d.wasm`) and direct typed-array column access for engine simulation hot paths susceptible to AOT accessor overhead.

## Impact

- **New packages**: `packages/native-host` (Rust workspace), `packages/backends/render-native`, `packages/backends/audio-native`, and `@takten/platform/native` subpath in `packages/platform`.
- **Modified packages**: `packages/tools/host` (`TARGETS`/`PLATFORM_TARGETS`), `packages/tools/build` (`bundle.ts`, `build.ts`, `native` target), `packages/tools/cli` (`build --target native`), `packages/features/transform` (typed-array column hot paths), and `packages/ecs` (AOT-friendly schema/query hygiene).
- **Tooling & CI**: Three-OS build matrix (macOS, Windows, Linux) compiling the Rust `cdylib` and Bun 1.5 AOT executable with SHA-256 verified prebuilt host binaries.
- **Runtime constraints**: Preserves strict separation between portable game runtime packages (`tsconfig.games.json`, no Bun APIs in core/features) and host-specific backend packages (`bun:ffi` confined strictly to native backend packages).
