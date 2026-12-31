# Design: Async Pipeline Warmup, Hardware GPU Timestamps, and Render Debug Views

## Context

In `packages/backends/render-pixi/src/gpuCaps.ts:19-28`, `gpuCaps()` probes only `{ mobile, halfFloatTargets }`, while `packages/backends/render-pixi/src/three/measure.ts:49-53` counts only `DirectionalLight` shadow maps. As Takten adopts shadow atlases, Clustered Forward+, WBOIT, Hi-Z SSR, SSIL, and stylized passes, developers need authoritative capability probing, zero-hitch async pipeline pre-compilation, real hardware GPU pass timings, and one-click diagnostic visualization modes.

## Goals / Non-Goals

- **Goals**:
  - Centralize all hardware capability/limit queries in `GpuCaps` (probed once per device generation).
  - Eliminate first-use shader compile hitches via non-blocking `KHR_parallel_shader_compile` (WebGL2) and `compileAsync` (WebGPU) inside Effect-scoped warmup tasks.
  - Measure real per-pass GPU milliseconds via non-blocking ring-buffered timestamp queries.
  - Provide complete real-time 3D debug visualization overlays usable in both editor and runtime debug builds.
- **Non-Goals**:
  - Capturing raw GPU command streams for offline frame debuggers or shipping debug visualization shaders in production builds that disable diagnostics.

## Architecture & Decisions

### 1. Extended `GpuCaps` Contract (`@takten/render`, `gpuCaps.ts`)

- Extend `GpuCaps` with exact typed fields:
  - `mobile: boolean`
  - `halfFloatTargets: boolean`
  - `float32Filterable: boolean`
  - `maxTextureImageUnits: number` (WebGL2 `gl.getParameter(MAX_TEXTURE_IMAGE_UNITS)`; WebGPU `device.limits.maxSampledTexturesPerShaderStage`)
  - `maxTextureSize: number`
  - `maxAnisotropy: number`
  - `parallelShaderCompile: boolean` (`gl.getExtension("KHR_parallel_shader_compile")` / true on WebGPU)
  - `timestampQuery: boolean` (`gl.getExtension("EXT_disjoint_timer_query_webgl2")` / `device.features.has("timestamp-query")`)
  - `drawBuffersIndexed: boolean` (`gl.getExtension("OES_draw_buffers_indexed")` / true on WebGPU)
  - `multiDraw: boolean` (`gl.getExtension("WEBGL_multi_draw")` / true on WebGPU)
  - `reversedZ: boolean` (`gl.getExtension("EXT_clip_control") && floatDepth` / true on WebGPU)
  - `depthStencilTexture: boolean` (true in core WebGL2 and WebGPU)
- Probe once inside `SpatialDevice` and clear cached `capabilities` on `restore()` so restored contexts re-probe cleanly.

### 2. Zero-Hitch Async Shader & Pipeline Warmup (`Effect`-Scoped)

- Expose `warmupView(scene, camera, options)` returning an `Effect.Effect<WarmupReport, Error>` (strictly outside per-frame hot loops, honoring interruption via `Effect.onInterrupt`!).
- **WebGPU**: invoke `renderer.compileAsync(scene, camera)` (which drives `device.createRenderPipelineAsync` internally in Three.js `0.188.0`), plus pre-compile enabled post-process/shadow/cluster compute & render pipelines concurrently.
- **WebGL2**:
  - When `KHR_parallel_shader_compile` is available, trigger Three.js `renderer.compile(scene, camera)` in bounded per-frame time slices (or batch shader compilation first, then poll `gl.getProgramParameter(prog, ext.COMPLETION_STATUS_KHR)` on subsequent animation frames before binding!) so `LINK_STATUS` reflection never blocks the browser main thread for 150 ms.
  - When `KHR_parallel_shader_compile` is absent, time-slice compilation across frames using a configurable per-frame millisecond budget (e.g. `4 ms`) so loading spinners stay responsive.
- Preserve context-loss guard in `deviceGL.ts#guardProgramQueries` so `COMPLETION_STATUS_KHR` polling stays safe across WebGL2 context loss (already noted at `deviceGL.ts:77`!).

### 3. Hardware Per-Pass GPU Timestamp Profiler

- Allocate a 3-frame ring buffer of timestamp queries lazily only when `diagnosticsEnabled && caps.timestampQuery`:
  - **WebGL2 (`EXT_disjoint_timer_query_webgl2`)**: wrap each named render pass with `gl.beginQuery(ext.TIME_ELAPSED_EXT, query)` / `gl.endQuery(ext.TIME_ELAPSED_EXT)` (note: WebGL2 `TIME_ELAPSED_EXT` does not allow nested queries — bracket sequential top-level passes cleanly!). Read back queries from `frame - 2` only when `QUERY_RESULT_AVAILABLE === true` AND `gl.getParameter(ext.GPU_DISJOINT_EXT) === false`; divide nanoseconds by `1e6` for ms.
  - **WebGPU (`timestamp-query`)**: pass `timestampWrites: { querySet, beginningOfPassWriteIndex, endOfPassWriteIndex }` on each `GPURenderPassDescriptor` / `GPUComputePassDescriptor`, resolve into a 3-slot staging ring buffer via `encoder.resolveQuerySet` + `copyBufferToBuffer`, and read completed slot asynchronously (`mapAsync` on non-active ring slot — never blocking the frame!).
- Expand `measureScene` (`measure.ts`) to inspect all `SpotLight`/`PointLight` shadows, shadow atlases, `BatchedMesh` internal geometry/matrix buffers, Hi-Z/SSR/SSIL/WBOIT/planar targets, reflection probes, and report `peakSamplers` vs `caps.maxTextureImageUnits`.

### 4. Real-Time 3D Render Debug Visualization Modes

- Add `debugView?: RenderDebugMode` on `View3D` / editor viewport options (default `"none"`):
  - **Material / Prepass modes** (`albedo`, `normal`, `roughness`, `metalness`, `linearDepth`, `aoBentNormal`, `ssil`, `ssr`): render a single full-screen diagnostic composite from the existing prepass/GBuffer/effect targets (or material override pass for albedo/metalness).
  - **`shadowCascades`**: overlay color-coded cascade index `[0: green, 1: yellow, 2: orange, 3: red]` + split blend bands on lit opaque surfaces.
  - **`lightClusters`**: sample the Clustered Forward+ cluster grid (`count / maxPerCluster`) as a cool-to-hot heatmap (`blue -> cyan -> yellow -> red -> magenta overflow`).
  - **`overdraw`**: render opaque + transparent geometry into an `R16F` target with `AdditiveBlending` (`src = ONE, dst = ONE`, `depthTest = false` or depth-tested selectable) outputting `vec4(1.0 / 16.0)` per shaded fragment, mapped through a perceptual heatmap ramp so overdraw hotspots jump out instantly!
  - **`mipDensity`**: compute hardware mip level from UV screen-space Jacobian (`0.5 * log2(max(dot(du, du), dot(dv, dv)))` in `precision highp float;`) mapped to color bands (`blue = over-detailed / sub-mip 0`, `green = ideal 1:1 texel ratio`, `red = under-sampled blurry mip`).
  - **`wireframe`**: overlay screen-space barycentric/wireframe topology over shaded geometry.
- Tree-shakeable build flag: debug overlay shader modules live in a dedicated lazy chunk (`packages/backends/render-pixi/src/three/debugViews.ts`) imported dynamically only when `debugView !== "none"`, ensuring zero bundle weight in production mini-game builds.

## Risks / Trade-offs

- **WebGL2 `TIME_ELAPSED_EXT` browser privacy quantization**: Some browsers quantize or gate `EXT_disjoint_timer_query_webgl2` and WebGPU `timestamp-query` behind flags for timing-attack mitigation. Always treat hardware timestamps as optional diagnostic telemetry, never as a gameplay or correctness dependency, and report explicit availability status.
- **Shader debug overrides mutating cached materials**: Never mutate production `Material` objects in place for debug views; route through `scene.overrideMaterial` or dedicated isolated debug passes so toggling back to `"none"` restores production rendering instantaneously with zero shader recompilation.
