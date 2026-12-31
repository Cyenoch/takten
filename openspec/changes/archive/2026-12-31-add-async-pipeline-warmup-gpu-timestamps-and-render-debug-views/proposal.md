# Why

Delivering high-end 3D rendering features without runtime hitch elimination, hardware GPU timing visibility, and real-time render-pass visual debugging leaves developers blind to performance regressions and exposes players to shader-compilation stutters:

1. **Minimal GPU capability probing (`packages/backends/render-pixi/src/gpuCaps.ts:19-28`)**: `gpuCaps` currently reports only `{ mobile, halfFloatTargets }`, ignoring `maxTextureImageUnits`, `maxTextureSize`, `maxAnisotropy`, `KHR_parallel_shader_compile`, `EXT_disjoint_timer_query_webgl2` / WebGPU `timestamp-query`, `OES_draw_buffers_indexed`, `WEBGL_multi_draw`, and `float32Filterable`. Advanced passes lack a single authoritative capability contract.
2. **First-use shader compilation hitches**: Complex material + shadow + clustered-light + post-process variants compile synchronously the first frame an entity enters the frustum, causing 30–250 ms frame drops on WebGL2 and WebGPU.
3. **Incomplete shadow & GPU-pass timing attribution (`packages/backends/render-pixi/src/three/measure.ts:49-53`)**: `measureScene` inspects only `DirectionalLight` shadow maps and CPU counters, providing zero hardware GPU pass timings (milliseconds spent in Shadows, Opaque, GTAO/SSIL, Hi-Z SSR, Particles, WBOIT, and Post-Processing) and missing atlas/BatchedMesh/local-shadow memory attribution.
4. **No real-time 3D viewport render debug visualization modes**: Diagnosing broken normals, excessive overdraw, shadow cascade boundaries, clustered light density, texture mip-texel density, or AO/SSIL/SSR artifacts requires manually editing shaders instead of toggling deterministic diagnostic views.

# What Changes

- **Comprehensive `GpuCaps` capability contract**: Extend `GpuCaps` (`@takten/render`, `gpuCaps.ts`) to probe and expose exact hardware limits and optional extensions (`maxTextureImageUnits`, `maxTextureSize`, `maxAnisotropy`, `parallelShaderCompile`, `timestampQuery`, `drawBuffersIndexed`, `multiDraw`, `reversedZ`, `float32Filterable`, `depthStencilTexture`) once per device creation/restoration.
- **Zero-hitch async shader & pipeline warmup**: Add a scoped async pipeline pre-compilation API leveraging WebGL2 `KHR_parallel_shader_compile` (non-blocking `COMPLETION_STATUS_KHR` polling across frames/loading screens) and WebGPU `renderer.compileAsync` (`createRenderPipelineAsync`) to pre-warm declared material, shadow, clustered-light, WBOIT, and post-process variants without blocking the main thread.
- **Hardware per-pass GPU timestamp profiler**: Add non-blocking ring-buffered GPU pass timing (`EXT_disjoint_timer_query_webgl2` with disjoint-frame discard on WebGL2; `GPUQuerySet("timestamp")` + staging readback pool on WebGPU) and expand `measureScene` to report per-pass GPU milliseconds, shadow atlas utilization, sampler binding counts, and `BatchedMesh`/probe/Hi-Z memory.
- **Real-time 3D render debug visualization overlays**: Add an opt-in diagnostic view mode selector (`"none" | "albedo" | "normal" | "roughness" | "metalness" | "linearDepth" | "shadowCascades" | "lightClusters" | "overdraw" | "mipDensity" | "aoBentNormal" | "ssil" | "ssr" | "wireframe"`) usable in both the Takten editor viewport and runtime debug builds.

# Capabilities

### Modified Capabilities

- `system-rendering-shaders` — Expand `GpuCaps`, add non-blocking async pipeline warmup (`KHR_parallel_shader_compile` / WebGPU async pipelines), and add hardware per-pass GPU timestamp profiling with zero-stall ring buffers.
- `system-3d-rendering` — Expose deterministic real-time 3D render debug visualization modes and complete shadow-atlas/`BatchedMesh`/sampler telemetry in scene diagnostics.

# Impact

- **Affected packages**: `packages/core/render`, `packages/backends/render-pixi`, `packages/tools/editor` (viewport debug mode toggle).
- **Dependencies**: Zero new dependencies. Builds directly on `measure-spatial-frame-costs` and `stream-spatial-environments-and-lods` preparation sets.
- **Determinism**: Strictly diagnostic and warmup infrastructure; zero effect on simulation state or final production pixels when debug mode is `"none"`.

# Non-Goals

- External OS-level GPU capture integration (RenderDoc / Xcode Metal capture launchers).
- Shipping debug visualization shaders in stripped production mini-game bundles when debug views are disabled at build time.
