## 1. Comprehensive `GpuCaps` & Scene Telemetry Expansion

- [ ] 1.1 Extend `GpuCaps` in `packages/core/render` and `packages/backends/render-pixi/src/gpuCaps.ts` to probe and cache `maxTextureImageUnits`, `maxTextureSize`, `maxAnisotropy`, `parallelShaderCompile`, `timestampQuery`, `drawBuffersIndexed`, `multiDraw`, `reversedZ`, `float32Filterable`, and `depthStencilTexture` once per device generation.
- [ ] 1.2 Expand `packages/backends/render-pixi/src/three/measure.ts` to attribute shadow atlases, local spot/point shadows, `BatchedMesh` pools, Hi-Z/SSR/SSIL/WBOIT/planar targets, reflection probes, and peak sampler counts against `maxTextureImageUnits`.

## 2. Async Pipeline Warmup & Hardware GPU Timestamp Profiler

- [ ] 2.1 Implement Effect-scoped non-blocking pipeline warmup in `packages/backends/render-pixi/src/three/` using `KHR_parallel_shader_compile` polling (with time-sliced fallback) on WebGL2 and `compileAsync` on WebGPU, ensuring clean interruption cleanup and context-loss safety.
- [ ] 2.2 Implement 3-frame ring-buffered per-pass GPU timestamp profiling (`EXT_disjoint_timer_query_webgl2` with disjoint discard on WebGL2; `GPUQuerySet("timestamp")` async staging pool on WebGPU) emitting per-pass GPU milliseconds without stalling frames.

## 3. Real-Time 3D Render Debug Visualization Overlays

- [ ] 3.1 Implement lazy-loaded `packages/backends/render-pixi/src/three/debugViews.ts` supporting `"albedo"`, `"normal"`, `"roughness"`, `"metalness"`, `"linearDepth"`, `"shadowCascades"`, `"lightClusters"`, `"overdraw"`, `"mipDensity"`, `"aoBentNormal"`, `"ssil"`, `"ssr"`, and `"wireframe"` across WebGL2 (`precision highp float;`) and WebGPU without mutating production materials.
- [ ] 3.2 Wire the debug view selector into `View3D` render options and editor viewport diagnostics; add unit and render tests verifying zero overhead when `"none"`, disjoint timer rejection, non-blocking warmup cancellation, and `bun run check` + `bun run test` passing.
