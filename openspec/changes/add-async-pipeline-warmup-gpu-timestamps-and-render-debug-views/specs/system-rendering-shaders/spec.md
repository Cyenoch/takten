## ADDED Requirements

### Requirement: Comprehensive Hardware GPU Capability Probing

`GpuCaps` (`@takten/render`) and `gpuCaps()` (`packages/backends/render-pixi/src/gpuCaps.ts`) MUST probe and cache hardware limits and optional extensions once per device generation — including `maxTextureImageUnits`, `maxTextureSize`, `maxAnisotropy`, `parallelShaderCompile`, `timestampQuery`, `drawBuffersIndexed`, `multiDraw`, `reversedZ`, and `float32Filterable` — resetting cleanly on context loss.

#### Scenario: Capability flags drive feature degradation deterministically across backends

- **WHEN** `openSpatialGL` or `openSpatialGPU` initializes or recovers from device loss
- **THEN** `caps()` populates all extended capability fields accurately from the live GL/GPU device without re-querying GL parameters on hot per-frame paths

### Requirement: Non-Blocking Async Shader and Pipeline Warmup

The 3D renderer MUST expose an Effect-scoped async pipeline warmup API using `KHR_parallel_shader_compile` on WebGL2 and `createRenderPipelineAsync` (`compileAsync`) on WebGPU so declared scenes, materials, and post-process variants finish compiling before first presentation without stalling frames.

#### Scenario: Parallel shader compilation polls without forcing synchronous GL link stalls

- **WHEN** a project warms a declared scene/material set on a WebGL2 host supporting `KHR_parallel_shader_compile`
- **THEN** the warmup scheduler initiates link jobs without calling blocking `getProgramParameter(LINK_STATUS)` until `COMPLETION_STATUS_KHR` reports ready, yielding cleanly across frames and reporting compilation counts and duration

#### Scenario: Warmup cancellation releases scratch targets cleanly

- **WHEN** a caller interrupts or cancels an in-flight async warmup Effect before completion
- **THEN** the renderer stops scheduling further compilation batches and frees any temporary warmup resources without leaking targets or corrupting live views

### Requirement: Zero-Stall Hardware Per-Pass GPU Timestamp Profiling

When GPU timestamp queries are supported and diagnostics are enabled, the renderer MUST record hardware GPU execution time (in milliseconds) for every major 3D pass (`shadowAtlas`, `depthNormalPrepass`, `opaque`, `gtaoSsil`, `hizSsr`, `transparentWboit`, `particles`, `postProcess`) via multi-frame ring buffers without ever stalling the active frame.

#### Scenario: Disjoint WebGL2 timer frames are discarded instead of reporting bogus spikes

- **WHEN** a WebGL2 host reports `GPU_DISJOINT_EXT === true` during timestamp readout
- **THEN** the profiler discards the tainted frame sample cleanly, retains valid pool capacity, and avoids injecting corrupted millisecond outliers into telemetry

#### Scenario: Missing timestamp extension degrades cleanly to explicit unavailable status

- **WHEN** a device or mini-game runtime does not expose `EXT_disjoint_timer_query_webgl2` or WebGPU `timestamp-query`
- **THEN** the profiler records zero GL/GPU errors and reports `gpuTimings: undefined` explicitly alongside CPU submission metrics
