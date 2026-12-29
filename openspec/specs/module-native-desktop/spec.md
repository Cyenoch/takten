# Native Desktop Host & Runtime

## Purpose

Defines the pure-Rust native desktop game host (`packages/native-host`), its batched `bun:ffi` ABI, native platform/render/audio runtime backends, and standalone WebView-free packaging for macOS, Windows, and Linux games.

## Requirements

### Requirement: WebView-free native desktop host

Games built for the `native` target SHALL execute inside a Bun AOT standalone executable backed by a pure-Rust dynamic library (`libtakten_native.{dylib,so,dll}`) providing windowing, input, high-refresh presentation, GPU rendering, and audio without embedding a WebView or browser runtime.

#### Scenario: Launch standalone native game executable

- **WHEN** a packaged `native` game executable starts on macOS, Windows, or Linux
- **THEN** it opens a native OS window, initializes the GPU surface and audio device via the native host library, and spawns no browser or WebView process.

#### Scenario: Reject authored C or C++ in native host package

- **WHEN** repository verification inspects `packages/native-host`
- **THEN** authored source files are Rust only and expose a flat C ABI for `bun:ffi`.

### Requirement: Batched zero-copy frame submission ABI

The native host ABI SHALL accept packed typed-array buffers for uniforms, vertices, indices, and commands in a bounded number of FFI calls per frame and drain OS input events into a caller-owned ring buffer without per-entity or per-draw-call FFI crossings.

#### Scenario: Submit 5,000 animated textured quads per frame

- **WHEN** `@takten/render-native` renders a frame containing 5,000 textured quads
- **THEN** the backend transfers the packed vertex/index buffers through a single batched draw submission per frame with zero steady-state heap allocations in the hot path.

#### Scenario: Poll keyboard, pointer, wheel, gamepad, and IME events

- **WHEN** the native frame loop polls input before stepping the simulation
- **THEN** all queued keyboard, pointer motion, pointer button, wheel, gamepad, resize, and text/IME events are copied into the caller-owned buffer in one FFI call.

### Requirement: Native WGSL shader reuse

`@takten/render-native` SHALL compile and execute Takten's existing `.wgsl.ts` shaders directly on Metal (macOS), Direct3D 12 (Windows), and Vulkan (Linux) without maintaining duplicate GLSL or MSL copies of built-in engine shaders.

#### Scenario: Render built-in sprite batch shader natively

- **WHEN** `@takten/render-native` initializes with the built-in batch WGSL shader
- **THEN** the shader compiles cleanly on the active native GPU backend and renders textured quads with matching premultiplied alpha blending and screen-space projection.

### Requirement: Uncapped display-driven frame pacing

The native platform loop SHALL follow the active display's refresh rate without imposing a hardcoded 60 Hz cap and SHALL support uncapped presentation modes while keeping fixed-step simulation cadence unchanged.

#### Scenario: Present on a 120 Hz display

- **WHEN** a native game runs in `Fifo` present mode on a 120 Hz display
- **THEN** frames present at the display's native cadence (~8.33 ms median interval) while simulation advances in fixed `step` increments.

#### Scenario: Report Vulkan or GPU adapter failure explicitly

- **WHEN** no valid GPU adapter or surface driver is available on the host
- **THEN** native initialization returns an explicit error with backend context and never runs silently with a black window.

### Requirement: Native audio backend contract

`@takten/audio-native` SHALL implement the `@takten/audio` `AudioBackend` contract over the native host's pure-Rust audio engine, covering voices, looping, fades, music streaming, pause/resume/seek, bus gains, and suspension.

#### Scenario: Play sounds and control bus gains without Web Audio

- **WHEN** a `native` game starts sound effects, streams music, fades a voice, and adjusts a bus gain
- **THEN** playback runs through the native audio device with no dependency on browser `AudioContext`.

### Requirement: Portable core boundary and editor separation

`bun:ffi` imports and native host loading MUST remain confined to native backend packages. Portable game logic packages (`@takten/core`, `@takten/ecs`, `@takten/features/*`) and `tsconfig.games.json` MUST stay free of Bun APIs. The editor SHALL continue running on Electrobun.

#### Scenario: Typecheck portable game sources alongside native backends

- **WHEN** `bun run typecheck` checks `tsconfig.games.json` and the native backend packages
- **THEN** core and feature packages contain zero `bun:ffi` or Bun-only imports while native backends compile cleanly for the `native` target.

### Requirement: Native spatial presentation

A native client selecting spatial graphics SHALL render its active 3D views on the host device through bounded frame submission. It SHALL compose depth-tested scenery, animated actors, equipped objects and screen UI in their authored order. The backend SHALL keep device resources scoped to the owning runtime and surface an explicit failure when a required input cannot be prepared.

#### Scenario: An operator lands in a populated valley

- **WHEN** the player chooses an operator, leaves the carrier and lands with other players
- **THEN** the presented world follows the live camera, depth hides occluded surfaces and the HUD stays aligned with the viewport
- **AND** the host renders uploaded shared geometry and current actor poses without a browser process or per-entity FFI submission

#### Scenario: Draw retained HUD vectors over a spatial view

- **WHEN** the lobby or in-game HUD draws a retained path, polyline, arc or sector
- **THEN** the native renderer uses its actual shape, paint, transformation, opacity and clipping, including overlays with zero layout size
- **AND** changing sweep, dash phase or opacity updates the displayed shape without rebuilding retained path geometry

#### Scenario: Refresh an offscreen view periodically

- **WHEN** a live offscreen camera publishes a 3D view and holds its output between refreshes
- **THEN** the next refresh can reuse the same depth, color and shadow storage without recording the held view again
- **AND** resizing, replacing or releasing an output retires its old storage once the last view using it is gone

#### Scenario: Resource cleanup after an incomplete scene

- **WHEN** a model load fails after an upload or the scene exits while a resource is shared
- **THEN** acquired resources are released exactly once after the final owner exits and the next scene cannot draw stale bindings

### Requirement: Native controls and sound in spatial games

The native runtime SHALL deliver movement, relative pointer motion, buttons, wheel and focus changes to the same game actions used for gameplay. Voices SHALL play the decoded resource identified by the public asset handle and release preparation ownership with the scene.

#### Scenario: Capture, aim and release

- **WHEN** a player captures the mouse, moves, aims, fires and then loses focus
- **THEN** the view tracks the relative input, the requested sound plays through the selected audio device and capture is released on loss of focus

### Requirement: Native camera submission and optical resources

The native renderer SHALL submit each refreshed camera's admitted spatial effects through the versioned frame interface and execute the shared WGSL on its device. Runtime and host SHALL reject incompatible layouts before invoking layout-dependent symbols. A frame SHALL account for the actual pass and texture costs of its selected views. Preparation, display and release SHALL share the same resource ownership.

#### Scenario: A stale host

- **WHEN** a runtime opens a library with an earlier camera layout
- **THEN** startup reports the expected and provided ABI before submitting any frame or invoking a symbol that requires the new layout

#### Scenario: Two active cameras and a held portrait

- **WHEN** two cameras use different optics and a portrait holds its published target between updates
- **THEN** the active views produce independent results, share immutable resources and report view costs without charging the held portrait for a new pass
- **AND** lowering quality, disabling effects, resizing or releasing the last view retires unused work and storage

#### Scenario: Interrupted camera preparation

- **WHEN** a lens pipeline or input fails to prepare or the device is replaced during setup
- **THEN** the failed preparation identifies the affected operation, releases partial allocations once and leaves subsequent views free of stale resources

### Requirement: Native geometry with shared vertex storage

A native client SHALL be able to prepare multiple triangle index sets for one resident vertex allocation. The host SHALL validate every set against the source vertex count and layout, preserve its skin binding and make each mesh independently releasable. The backend SHALL charge vertex storage once through the final reference and account for each retained index buffer.

#### Scenario: Retire the initial mesh first

- **WHEN** two indexed views share a skinned vertex buffer and the first mesh is destroyed
- **THEN** the second still draws its selected triangles with its own shadow identity and the vertex storage remains charged until its final owner retires

#### Scenario: Reject an incomplete or out-of-range triangle

- **WHEN** preparing a new indexed view references a missing mesh, a partial triangle or a vertex beyond the source allocation
- **THEN** the error identifies the bad reference, the source remains usable and the rejected view consumes no resident allocation
