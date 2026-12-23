# Layered effect performance, 2026-12-23

The two overlapping Frostline eliminations peaked at 36 draws, 1,495 submitted triangles and 5.15% visible coverage. After expiry, every case returned to the warmed scene's tracked residency with zero live effect objects and zero changed pixels. The separate Frostline game failed its mini-game package checks at measurement time.

## Reproduction

Run these commands separately from the repository root. Each invocation of the [pixel runner](../../../../packages/backends/render-pixi/pixels/run.ts) performs seven checks and prints the measurements as JSON.

```fish
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-vfx --perf
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-vfx --perf --webgpu
```

- Apple M5 Pro, 18 logical CPUs, 64 GiB, macOS 27.2.1 (26B131), Bun 1.5.0 WebView with system WebKit. The page reported cross-origin isolation, the requested graphics API, 1280 × 720 physical pixels, DPR 1 and high quality.
- The [fixture](../../../../packages/backends/render-pixi/pixels/vfxPerf.ts) uses the release pixel bundle and a single bare orthographic scene with the camera settings at measurement time (height 16, pitch 0.97). Frostline now uses pitch 0.87. Both compositions preload via `assets.whenLoaded`. The [landing test](../../../../packages/features/animation/src/vfx/player.test.ts) supplies the parameters for the two named recipes and ellipse on the screen layer. The runner stages the [actual elimination](../../../../packages/backends/render-pixi/pixels/fixtures/vfx/fx/elimination.vfx.json), five textures and model through the web asset publisher.
- Every play uses `VisualEffects.play` with seed 51. Zero skips the call, one starts at the center and two start together with the second origin shifted right by 48 px or 1 world unit. Both effects warm the shared caches together for 60 frames before the controls. Each row discards 120 more frames, then measures ten complete one-second cycles of 60 fixed 1/60 s advances.
- Three separate invocations per backend returned 7/7 checks each. Builds and performance runs were serialized for this measurement. Other processes shared the machine. The table uses whole runs with the least observed competing load per backend (WebGL2 run 2, WebGPU run 3). Two process snapshots per run showed up to ~107% CPU for another process during the selected WebGL2 run and only WebKit above 60% in the selected WebGPU run. Other runs coincided with Bun jobs and up to ~500% CPU from a background VM helper. The last column includes all three runs. Sampling cannot exclude brief contention or concurrent GPU work.

## Frame times in milliseconds

Frame percentiles use nearest ranks from 600 wall times per row, measured from before play and `app.frame` through [gpuIdle](../../../../packages/backends/render-pixi/pixels/gpuWork.ts) (one-pixel WebGL2 readback or WebGPU queue completion). CPU is the mean synchronous time up to submission, including the play call. Update is the mean time inside the app profiler's `visualEffects` and `particles` callbacks, a subset of CPU. Small callback means average quantized observations. Each backend has its own synchronization cost. The fixed order and shared runtime allow warmup and scheduling effects, so a faster overlap row does not establish a speedup.

| Backend | Effect      | Plays |  p50 |  p95 |  p99 | Update |    CPU | p95 range |
| ------- | ----------- | ----: | ---: | ---: | ---: | -----: | -----: | --------: |
| WebGL2  | landing     |     0 | 0.40 | 0.86 | 1.68 | 0.0021 | 0.1241 | 0.80–2.34 |
| WebGL2  | landing     |     1 | 0.38 | 0.64 | 0.86 | 0.0082 | 0.1133 | 0.64–2.34 |
| WebGL2  | landing     |     2 | 0.32 | 0.58 | 2.02 | 0.0089 | 0.0937 | 0.58–1.24 |
| WebGL2  | elimination |     0 | 0.36 | 0.68 | 2.00 | 0.0014 | 0.0761 | 0.40–0.68 |
| WebGL2  | elimination |     1 | 0.58 | 3.00 | 6.72 | 0.0274 | 0.3874 | 2.42–3.00 |
| WebGL2  | elimination |     2 | 0.58 | 1.22 | 5.54 | 0.0302 | 0.3389 | 1.22–2.18 |
| WebGPU  | landing     |     0 | 0.38 | 0.60 | 1.46 | 0.0012 | 0.0955 | 0.56–1.24 |
| WebGPU  | landing     |     1 | 0.36 | 0.56 | 0.80 | 0.0059 | 0.0823 | 0.54–0.64 |
| WebGPU  | landing     |     2 | 0.48 | 0.64 | 1.48 | 0.0074 | 0.0900 | 0.56–0.90 |
| WebGPU  | elimination |     0 | 0.32 | 0.46 | 0.56 | 0.0006 | 0.0585 | 0.46–1.08 |
| WebGPU  | elimination |     1 | 0.66 | 2.74 | 4.00 | 0.0217 | 0.3171 | 2.74–3.66 |
| WebGPU  | elimination |     2 | 0.66 | 1.06 | 3.80 | 0.0279 | 0.2703 | 1.06–1.48 |

Across the six invocations, 0 of 21,600 timed frames exceeded 16.67 ms. These measurements cover serialized work on a desktop WebView. Display cadence, compositor latency, actual missed refreshes, full combat with HUD and weather, mobile devices, WeChat, Douyin and native rendering remain unmeasured by this fixture.

## Submissions and projected footprint

An additional cycle requests a render diagnostic before each frame and reads pixels after consuming it. Screenshot redraws and diagnostic work stay outside the timed cycles. Values below are per-column maxima across the 60 samples, identical across both APIs and all runs. Draws count all backend submissions, including compositing. Submitted triangles use the measured vertex or index count including instances divided by three for this triangle-list scene. The particle batch includes zero-area spare quads. Coverage counts screen pixels whose RGB differs from the clean frame, counting overlaps once. It measures visible projected area after masking and blending. Hidden fragments and overdraw require separate GPU instrumentation.

| Effect          | Plays | Live particles | Spatial copies | Draws | Triangles | Changed pixels |  Screen | Drops |
| --------------- | ----: | -------------: | -------------: | ----: | --------: | -------------: | ------: | ----: |
| Either disabled |     0 |              0 |              0 |     2 |         3 |              0 |      0% |     0 |
| Landing         |     1 |             24 |              0 |     3 |        67 |             12 | 0.0013% |     0 |
| Landing         |     2 |             48 |              0 |     3 |       131 |             24 | 0.0026% |     0 |
| Elimination     |     1 |              0 |             25 |    25 |       749 |         38,454 |   4.17% |     0 |
| Elimination     |     2 |              0 |             50 |    36 |     1,495 |         47,461 |   5.15% |     0 |

The landing recipe uses the default white texel, with co-located shards. Its tiny footprint limits conclusions about large textured dust. Both fixtures have an interval where every output should be alive. Drops measure the shortfall from 24 particles or 25 presentation entities per play at peak, using particle views and presentation-world counts. This checks full admission for these inputs. It cannot classify rejection reasons under overload.

The [high particle budget](../../../../packages/features/particles/src/budget.ts) is 2,500. The [high spatial limits](../../../../packages/features/animation/src/vfx/spatial.ts) are 128 drawables and 262,144 triangles. The plate has one drawable per copy. Peak counts fit these limits. The [render audit](../../../../packages/tools/cli/src/renderAudit.ts) takes caller-supplied thresholds. Frostline supplies no additional draw or time threshold.

## Tracked residency in bytes

The pre-play row follows loading and one rendered frame. The warm row is identical for both disabled controls, peak landing residency and every final sample after natural expiry (tick 59). All six cases ended with zero particles, zero presentation entities and an exact RGB match to the original frame.

| State                 | Asset registry | Pixi textures | Spatial geometry | WebGL2 spatial targets | WebGPU spatial targets |
| --------------------- | -------------: | ------------: | ---------------: | ---------------------: | ---------------------: |
| Before first play     |        335,976 |  4 GL / 8 GPU |                0 |             14,745,600 |             18,432,000 |
| Warm and after expiry |        335,976 |       331,784 |              140 |             15,409,152 |             19,095,552 |
| Elimination peak, one |        335,976 |       331,784 |            4,788 |             15,409,152 |             19,095,552 |
| Elimination peak, two |        335,976 |       331,784 |            7,412 |             15,409,152 |             19,095,552 |

Pixi target and separate spatial texture counters stayed at zero. Asset registry estimates and renderer counters may cover the same source. The table keeps them separate. Shared resources stay resident in the running app. The counters exclude JS heap, process RSS, driver overhead and any resources outside [scene measurement](../../../../packages/backends/render-pixi/src/three/measure.ts) and [render stats](../../../../packages/backends/render-pixi/src/stats.ts). The runner disposes the scene after the final sample. Post-disposal process memory was not measured.

## Effect delivery checks

Two independent BuildService runs per target produced identical sorted relative paths and file bytes for each fixture. The digest column shows the first 12 hexadecimal characters of the SHA-256 over those path and content pairs. The spatial fixture loads both Frostline compositions with a minimal rendering entry. The planar fixture includes a named recipe, a particle file and an optional package. Its release graphs contained zero spatial VFX, Three, glTF tooling or editor modules.

| Fixture | Target | Web or main bytes | Optional bytes | Digest       |
| ------- | ------ | ----------------: | -------------: | ------------ |
| Landing | Web    |         1,583,656 |       included | a415c7fbc5df |
| Landing | WeChat |         1,491,098 |            267 | fbb7dd8d35ee |
| Landing | Douyin |         1,490,059 |            267 | 6403b50b9213 |
| Spatial | Web    |         2,345,521 |              — | b36c87aadfa8 |
| Spatial | WeChat |         2,279,029 |              — | f0d70fff0bfe |
| Spatial | Douyin |         2,277,998 |              — | c17cf2bb5610 |

The [mini-game startup tests](../../../../packages/tools/build/src/miniGameStart.test.ts) ran the bundled game scripts with simulated WeChat and Douyin hosts and GL, including first draw, hide, resume and context restoration. Douyin Developer Tools also rendered both fixtures. WeChat Developer Tools rejected the default tourist AppID with code 10. WeChat IDE pixels and physical phones remain unverified.

The macOS native planar run used wgpu at 960 × 640. GPU readback showed 24 particles in one draw with 144 indices and 3,330 changed pixels. Pausing held the image, advancing after resume matched uninterrupted playback, and cancellation and expiry both restored the background. The native AOT launch emitted require and sandbox warnings and exited successfully.

## Reverse seek

The synchronous prewarm limit counts capacity × copies × prewarm ticks across all root recipes. A 2,500-particle burst with 10 seconds of prewarm now fails validation before allocation. On Bun 1.5.0, the same orbit, damping and turbulence workload with 0.2 seconds of prewarm took 1.15 ms median and 1.38 ms p95 to rewind from 0.2 seconds to zero. With 54 particles and 10 seconds of prewarm it took 0.78 ms median and 0.92 ms p95. Each series measured 40 calls to preview.sample(0) plus app.frame(0) after five warmups, excluding UI and GPU work.

## Full Frostline package checks

The standalone landing has no game package. The following checks cover the entire Frostline project at measurement time, including unrelated game content. This snapshot used WebP for the snow and whiteout textures. The sizes and extension errors below predate the game's move to JPEG. These commands require the separate game checkout at examples/frostline. Each mini-game build used a separate temporary output directory.

```fish
bun packages/tools/cli/src/main.ts check examples/frostline --frozen
bun packages/tools/cli/src/main.ts build examples/frostline --target wechat --out (mktemp -d)/output --json
bun packages/tools/cli/src/main.ts build examples/frostline --target douyin --out (mktemp -d)/output --json
```

- Web check exited 0 with 10,368,131 B, zero errors and zero warnings.
- WeChat exited 1. The main package measured 10,279,509 B against the project budget of 4,000,000 B and the build's hard limit of 4,194,304 B.
- Douyin exited 1. The 8,022,551 B main package exceeded the project budget of 4,000,000 B and fit the build's single-package limit of 20,971,520 B.
- Both mini-game reports rejected `snow.webp` and `whiteout.webp` and reported missing app IDs and an ES2018 `import.meta` warning. The size reports describe staged candidates. Neither command produced an accepted mini-game build.
