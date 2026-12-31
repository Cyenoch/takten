# Lighting verification

Run on December 31, 2026 with Bun 1.5.0 on an Apple M5 Pro, Darwin 27.2.0 arm64. The shared worktree started from `d05e8b9a`. Its cluster, bake and probe implementations matched local `main` at `70ab0d53` before integration. The archived `2026-12-29-deliver-spatial-lighting` design establishes their ownership. [Design decisions](design.md) explain the changes to the December 25 draft.

## Runs

| Target        | Observed renderer                          |                                                   Checks passed |
| ------------- | ------------------------------------------ | --------------------------------------------------------------: |
| WebKit WebGL2 | Apple GPU                                  |                                             397 lighting checks |
| WebKit WebGPU | Apple adapter                              |                                             399 lighting checks |
| Chrome WebGL2 | ANGLE Vulkan SwiftShader, software         |                                  117 cluster, 23 area, 46 probe |
| Native wgpu   | Local ABI 9 debug host, 960 × 640 readback | 26 clustered comparisons plus the lighting benchmark assertions |
| Bun           | 17 focused test files                      |                                                       320 tests |

The browser suites used independent engine fixtures. The main WebKit views used reversed depth and float32 LTC textures. Both WebKit backends and Chrome WebGL2 also exercised standard depth. The WebGPU fixture explicitly disabled optional features on a second device on the same Apple adapter to exercise the half-float path. Hardware limited to half-float filtering, phones and mini-game hosts were outside this run.

The WebKit lighting counts precede two additional UV1 checks. The subsequent probe suite passed all 46 checks on each WebKit backend and Chrome WebGL2. WebKit device and recovery tests passed 121 checks on WebGL2 and 119 on WebGPU. The WebGPU refusal suite passed nine checks. The parity fixture submitted all 42 WebGPU frames across three quality tiers. Five build tests passed for renderer selection, optional shader imports, WebGPU packaging, mini-game fallback and shared dependency resolution.

## Clustered lights · 1.1–1.3

- `packages/render/src/lightClusters.test.ts` checks the eight frustum corners at the two clip planes, shifted projections, partial words, storage reuse, dense overlap and conservative coverage of finite lights. All 256 lights can occupy one region in 5,376 bytes of masks.
- `lightingDepth.ts` rendered 256 distinct red and green pools in a 128 × 128 target through both Three.js light tables. Both depth conventions lit 256 centres with eight words. Direct versus clustered and standard versus reversed images had a maximum channel difference of zero. WebGL2 reported unsigned masks, 5,504- and 16,384-byte blocks and no GL error.
- `lightingClusters.ts` compared the expanded list with direct traversal. At 64, 96 and 256 sparse lights both WebKit paths reported zero omissions and zero channel difference. The test also covers 16 to 17 lights, overlap, an unbounded lamp, offscreen support, shadowed spots and a lower-ranked 257th light.
- The native benchmark compared orthographic and perspective views at 13 counts each. At 64, 96, 256 and 257 the largest channel difference was zero. The 256-light table used 21,792 bytes including its header. The same run exercised 73 shadow coverage cases, 16 finite-light cases and 24 camera-relative cases.

## Full-resolution measurements

The WebKit lighting benchmark passed 21 checks on WebGL2 and 23 on WebGPU. It alternated the reference and candidate in ABBA order at 1920 × 1080 on high quality, with 100 timed frames per mode and separate diagnostic samples. Every warm workload reported zero omissions and zero program compilations. The empty first diagnostic took 43.74 ms on WebGL2 and 32.40 ms on WebGPU.

The table shows drained frame intervals in milliseconds, with the direct reference followed by the clustered setting. The probe row compares the same room with the probe disabled and enabled. Each interval includes waiting for the GPU to finish. The host was shared during integration.

| Backend | Workload        |        Median |           p95 |           p99 |       Maximum |
| ------- | --------------- | ------------: | ------------: | ------------: | ------------: |
| WebGL2  | 8 distributed   |   1.90 → 1.40 |   3.26 → 2.20 |   3.64 → 2.48 |   3.68 → 2.72 |
| WebGL2  | 96 distributed  |   4.06 → 2.06 |   4.60 → 2.86 |   4.66 → 3.08 |   4.66 → 3.08 |
| WebGL2  | 256 distributed |   8.72 → 3.80 |   9.60 → 4.90 |   9.74 → 6.22 |   9.76 → 9.44 |
| WebGL2  | 256 dense       | 18.04 → 18.68 | 19.62 → 20.42 | 20.14 → 21.00 | 20.22 → 21.52 |
| WebGL2  | Probe           |   0.90 → 1.70 |   1.72 → 2.56 |   1.84 → 2.70 |   1.86 → 2.82 |
| WebGPU  | 8 distributed   |   1.58 → 2.38 |   2.64 → 2.88 |   2.72 → 3.52 |   2.76 → 7.70 |
| WebGPU  | 96 distributed  |   3.72 → 1.84 |   5.08 → 3.18 |   5.78 → 3.56 |   6.10 → 3.78 |
| WebGPU  | 256 distributed |   6.10 → 2.74 |   7.36 → 3.66 |   8.74 → 4.14 |   8.78 → 5.78 |
| WebGPU  | 256 dense       | 12.68 → 12.58 | 13.70 → 13.62 | 14.00 → 14.30 | 14.46 → 15.00 |
| WebGPU  | Probe           |   0.56 → 1.22 |   1.06 → 1.52 |   2.00 → 2.44 |   2.42 → 2.70 |

At 256 distributed lights, median CPU submission changed from 1.12 to 1.16 ms on WebGL2 and from 0.96 to 0.80 ms on WebGPU. Median clustered table construction took 0.06 and 0.04 ms respectively. WebGL2 uploaded 21,888 bytes in either mode. WebGPU uploaded 12,304 bytes for direct traversal and 17,680 for clustered traversal. WebGPU's timestamped pass median fell from 4.845 to 1.723 ms. WebGL2 reported GPU queries unavailable. With eight or 256 dense lights the clustered setting selected direct traversal, reporting `few` and `dense` respectively. The eight-light WebGPU interval rose by 0.80 ms despite both modes using direct traversal. Dense views still paid the cost of checking coverage.

### Native wgpu

The debug host prepared the 1920 × 1080 workload in 612.53 ms. Each mode ran for 100 measured frames. The host reported no GPU timestamps. The intervals below run from one frame start to the next and include pose updates, submission and host waits. All direct and clustered image pairs matched byte for byte.

| Workload        |       Median |           p95 |           p99 |       Maximum |
| --------------- | -----------: | ------------: | ------------: | ------------: |
| 8 distributed   |  8.10 → 8.19 |   9.26 → 9.24 |   9.57 → 9.39 |   9.81 → 9.39 |
| 96 distributed  |  8.11 → 8.13 |   9.22 → 9.18 |   9.41 → 9.33 |   9.43 → 9.34 |
| 256 distributed |  8.23 → 8.18 |   9.23 → 9.23 |   9.34 → 9.27 |   9.34 → 9.30 |
| 256 dense       | 16.59 → 9.02 | 25.19 → 25.54 | 26.03 → 26.08 | 26.12 → 26.36 |
| Probe           |  8.12 → 8.11 |   9.20 → 9.16 |   9.31 → 9.22 |   9.35 → 9.37 |

The dense 256-light pair used direct traversal in both modes. Its mean intervals were 16.00 and 15.26 ms. Extending the far plane to 120 metres kept all 256 lamps in the receiver's slice while forcing eight-word masked traversal. The same image took 15.82 ms on average with a 25.44 ms maximum. At 256 distributed lights the sampled table upload grew from 16,384 to 21,792 bytes.

## Rectangular lights · 2.1–2.2

- Scene serialization, direct ECS writes and actual frames cover default dimensions, stored precision, zero and negative lengths, non-finite inputs and recovery. The generated `Light3D` reference lists `rectArea`, width and height. The integration run of `bun run docs:check` at 06:23 UTC passed with these fields.
- The 160 × 160 fixture measures both highlight axes at half peak. WebKit WebGL2 and WebGPU gave 64 × 8 pixels at roughness 0.16 and 68 × 26 at 0.5. Linear peak fell from 0.831 to 0.198. A quarter turn gave 8 × 64. Normal incidence on an orthographic receiver gave 80 × 10, and the resized clearcoat reflection gave 40 × 20. Comparing the six saved images across these backends gave a maximum channel difference of 1 in 255.
- The diffuse centre and outer sample were 0.0931 and 0.0144 in linear red. Turning the emitter away or collapsing either orientation axis removed its contribution. A targeted pixel inspection returned zero with the panel disabled.
- Low quality allocated zero LTC textures on first draw. The first high-quality frame reused both prepared 65,536-byte tables and compiled zero programs. Device loss retired both IDs. Replacement drew the original image with a fresh pair.
- Before the device-scoped feature check, a WebGPU device without `float32-filterable` allocated four LTC textures after a float32-capable renderer ran in the same page. With the fix, alternating half-float, float32 and half-float views each increased `renderer.info.memory.textures` by two. Their combined table sizes were 65,536, 131,072 and 65,536 bytes respectively. The blue-only panel produced a centre value of 51 on each run. The two standard-depth images matched exactly. The same restricted device measured 0 in shadow and 236 in light with a `depth32float` PCSS atlas.
- Four medium panels and eight high panels with the same total radiance matched a single panel. Under mixed load, eight panels coexisted with 255 clustered lamps and one mapped point. Only the ninth panel lost admission. An opaque blocker reduced the point light's measured visibility to zero on both WebKit paths. Linear red at the sample rose from 0.5967 to 1.1475 when the shadow was disabled. Low quality retained the four highest-priority local lights.
- Native wgpu's command stream has no rectangular light or LTC bindings. The native test and host readback verify the reported limit. Adding a panel reported `unsupported` and left the ambient and probe image byte-identical.

## Baked irradiance · 3.1–3.3

- Media tests compare cold and cached bytes, changes to optical inputs, partial blockers, cutouts and thin sheets. Graphics3d tests exercise source lifetime, malformed data, non-aligned input, out-of-order replacement, visibility planes and volume placement. WebKit and native read the same signed TKPV fixture.
- A fixed Walk pose from the engine's published skinned model fixture moved through nine positions across an open partition. The camera followed the actor. With 1,728 skinned vertices, summed linear red rose from 361.20 to 589.00 on WebGL2 and 361.21 to 589.02 on WebGPU. Each sample was within 4% of the expected linear transition. The three captured positions differed by at most 1 in 255 across WebKit backends.
- The sealed partition gave 0.0307 red on the dark side, 0.4508 on the bright side and 0.0319 outside. Both wall faces also ran with normal maps, instances and offsets up to 256 metres. Negative L2 ringing preserved ambient red at 0.0319 while green rose to 0.2831. The native linear readback gave 0.0318 and 0.2864.
- On both browser paths a white lightmap raised all channels from 0.0319 to 0.0630. Disabling the probe changed zero pixels. Native wgpu has a probe storage binding and lacks a `Surface3D.lightMap` input. The lightmap precedence measurement covers the two Three.js backends.
- A published model with mirrored UV1 coordinates gave linear red 0.855 on the left and blue 0.863 on the right. Toggling the active probe changed zero pixels while the map was present. Removing the lightmap restored the red probe contribution at 0.418.

## Reproduction

Run from the repository root. The native commands below use the local macOS debug host and a populated Cargo cache.

```sh
bun packages/backends/render-pixi/pixels/run.ts spatial-lighting --out .scratch/spatial-ltc/full-gl
bun packages/backends/render-pixi/pixels/run.ts spatial-lighting --webgpu --out .scratch/spatial-ltc/full-gpu
bun packages/backends/render-pixi/pixels/run.ts spatial-lighting-probes --out .scratch/spatial-ltc/probes-gl
bun packages/backends/render-pixi/pixels/run.ts spatial-lighting-probes --webgpu --out .scratch/spatial-ltc/probes-gpu
bun packages/backends/render-pixi/pixels/run.ts spatial-device
bun packages/backends/render-pixi/pixels/run.ts spatial-device --webgpu
bun packages/backends/render-pixi/pixels/run.ts webgpu-refused --webgpu
bun packages/backends/render-pixi/pixels/run.ts spatial-parity --webgpu --out .scratch/spatial-ltc/parity-gpu
bun test packages/tools/build/src/build.test.ts --test-name-pattern 'configured renderer selects the Three graph|spatial views ship only the selected filters|ships the code of WebGPU|cannot be built for a mini game|single canonical copy' --timeout 90000
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-lighting --perf --out .scratch/spatial-ltc/perf-gl
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-lighting --perf --webgpu --out .scratch/spatial-ltc/perf-gpu
bun packages/backends/render-pixi/pixels/run.ts spatial-lighting-area --chrome --out .scratch/spatial-ltc/area-chrome
bun packages/backends/render-pixi/pixels/run.ts spatial-lighting-clusters --chrome --out .scratch/spatial-ltc/clusters-chrome
bun packages/backends/render-pixi/pixels/run.ts spatial-lighting-probes --chrome --out .scratch/spatial-ltc/probes-chrome
cargo build --lib --frozen --manifest-path packages/native-host/Cargo.toml --target-dir .scratch/spatial-ltc/native-target --jobs 5
TAKTEN_NATIVE_LIB=.scratch/spatial-ltc/native-target/debug/libtakten_native.dylib bun packages/backends/render-native/src/testing/spatialLighting.bench.ts .scratch/spatial-ltc/native
TAKTEN_NATIVE_LIB=.scratch/spatial-ltc/native-target/debug/libtakten_native.dylib bun packages/backends/render-native/src/testing/spatialLighting.bench.ts .scratch/spatial-ltc/native --perf
bun test --only-failures packages/render/src/{lightClusters,lightingDiagnostic}.test.ts packages/features/graphics3d/src/{authoring,probes}.test.ts packages/tools/media/tests/lightProbes.test.ts packages/backends/render-pixi/src/three/{scene,depth,localLightsGL,lightingPixel,probe}.test.ts packages/backends/render-native/src/spatialScene.test.ts packages/commands/src/{presets,authoringCoverage}.test.ts packages/backends/render-pixi/src/three/warmup.test.ts packages/backends/render-pixi/src/{shaderPrecision,diagnostics,gpuCaps}.test.ts
```

The focused runs cover the rendering and authoring checks. Task 3.3 also requires the repository-wide `bun run check` and `bun run test` integration results.
