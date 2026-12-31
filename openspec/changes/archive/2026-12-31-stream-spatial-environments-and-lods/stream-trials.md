# Spatial streaming trials

## Reproduction

Run each command from the repository root in a separate process, with a single active graphics test at a time.

```sh
bun packages/tools/editor/scripts/spatialStreaming.ts
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-stream --perf
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-stream --perf --webgpu
```

The project script creates an isolated project and deletes it on exit. The two pixel commands emit the complete per-trial JSON including first-use samples and per-domain residency counters. All results below are local measurements on an Apple M5 Pro, Darwin 27.2.0 arm64, Bun 1.5.0 and AppleWebKit 605.1.15. The integration checkout included local changes on top of `635f628f67f841fd5d9565e0a144b62bb17f9a08`. The lockfile SHA-256 was `7d87e303349b658a91cbec6b35b46ba965c9018beeb9f0d74d1845886e2a4b8a`.

## Project entry points and recovery

The neutral scene uses a 12 × 8 heightfield split into four adjoining tiles at strides one and two, eight placements of the Bank scene from the shared grove fixture, two linked interiors, a directional light and an offscreen caster. One orthographic camera draws the screen, its opposite updates a named target and a third camera holds a second target. The scene declares its base, exact mesh, deviation and hysteresis through the public components. The engine owns selection, loading and parameter updates. The project observes the two asset handles and completed pictures through the public services.

The generated game type check passed. The integration run regenerated the component documentation. The checked pages describe the evaluated deviation, hysteresis, interior links, tile edges and sampling stride. The editor language service configuration was materialized before capturing the project revision. The script checked the same revision after restoration, after the Web release ran and during editor Play. Each run uses its own temporary project path, which participates in the revision.

- The captured revision was `f8ccb356f9d659be1b2c4dbd3435d00a755d0fc9896a6f769b2e6a99b8882178`. Saved, cached and isolated session calls to `generate()` agreed on the scene data, spatial index and generated presentation module. Their combined SHA-256 was `d57627f5268ccb1ac8d863652ea1f2e98ff57dc51291393bf27c63941b34b58c`.
- The CLI camera query returned ten conservative candidates at that revision including all eight banks. Seed 42 ran 60 headless steps, starting at hash 4217787539 and ending at 2214632176. Repeating the inspection after rollback returned the same result.
- The development page, local Web release and editor Play each reported one screen, two named targets with completed pictures and both model handles loaded. They had presented 10, 12 and 22 frames respectively when sampled. The editor opened the authored scene and its viewport before Play.
- Local Web, WeChat and Douyin releases contained 20, 9 and 9 files respectively. Each included two files for the base and two for the exact level. Both mini-game builds placed the exact files in `subpackages/detail/` and the required base in the main package.
- Moving the required base to the optional package failed the WeChat release at `scenes/main.scene`, chunk and entity `bank0`, naming `grove.lod` and `detail`. The accepted directory still matched its digest. Restoring the configuration reproduced the captured source revision, generated presentation declaration, index, headless result and complete WeChat release. The SHA-256 of sorted relative paths and file digests was `3784f612f9ef72a051d220f55841a24d33beaf801bd78eda9c7e45c6052c54ff` before failure, after rejection and after rebuilding.

## Presentation windows

The performance fixture isolates the eight repeated Bank placements and three cameras. It uses seed 42, low quality, AA off, DPR 1, a 1280 × 720 screen, a 640 × 360 reverse target and a 320 × 180 held target. Each 600-frame window runs the same two 300-frame zoom and pan cycles. The screen and reverse camera refresh every frame. The held target draws once per pair. Both active cameras must display authored levels, independently crossing the detail threshold.

Each cold trial starts a fresh app and renderer, creates the scene and awaits the mandatory base. The setup column measures scene creation through base readiness. The retained trial keeps that app and both source leases, waits for loading and restarts the camera path. Exact device admission can still occur during a retained trial. Browser and driver caches persist between trials. Each trial counted 600 completed screen submissions through `onPresented`. Timings include frame zero. Interval is the elapsed time between animation frame callbacks around submission, with diagnostics enabled. CPU measures the synchronous frame call and diagnostic collection. Display scanout and physical memory were unavailable.

All times are milliseconds. Draws are total submissions across the window followed by the maximum in a single frame. Uploads are the maximum reported device writes in one frame. Peak is the largest simultaneous tracked allocation estimate, in bytes. Setup applies only to the cold run.

### WebGL2

| Pair | Trial    | Setup | Median |   p95 |   p99 | Worst | CPU p95 | Draws total / max | Uploads (B) | Peak (B) |
| ---: | -------- | ----: | -----: | ----: | ----: | ----: | ------: | ----------------: | ----------: | -------: |
|    1 | cold     |  8.24 |  16.66 | 18.14 | 18.60 | 69.66 |    2.72 |          3603 / 9 |        2152 | 15669260 |
|    1 | retained |     — |  16.66 | 17.88 | 18.26 | 20.92 |    1.66 |          3600 / 6 |         976 | 15669260 |
|    2 | cold     |  6.62 |  16.66 | 18.00 | 18.46 | 21.30 |    2.30 |          3603 / 9 |        2152 | 15669260 |
|    2 | retained |     — |  16.66 | 17.90 | 18.48 | 27.10 |    1.80 |          3600 / 6 |         976 | 15669260 |
|    3 | cold     |  5.56 |  16.66 | 17.82 | 18.52 | 26.54 |    2.32 |          3603 / 9 |        2152 | 15669260 |
|    3 | retained |     — |  16.66 | 17.86 | 18.42 | 18.68 |    1.86 |          3600 / 6 |         976 | 15669260 |
|    4 | cold     |  3.72 |  16.66 | 18.02 | 18.24 | 18.82 |    2.14 |          3603 / 9 |        2152 | 15669260 |
|    4 | retained |     — |  16.66 | 17.98 | 18.50 | 18.82 |    1.18 |          3600 / 6 |         976 | 15669260 |
|    5 | cold     |  3.98 |  16.66 | 18.18 | 18.58 | 18.94 |    1.62 |          3603 / 9 |        2152 | 15669260 |
|    5 | retained |     — |  16.66 | 18.34 | 18.74 | 19.98 |    1.08 |          3600 / 6 |         976 | 15669260 |

### WebGPU

| Pair | Trial    | Setup | Median |   p95 |   p99 |  Worst | CPU p95 | Draws total / max | Uploads (B) | Peak (B) |
| ---: | -------- | ----: | -----: | ----: | ----: | -----: | ------: | ----------------: | ----------: | -------: |
|    1 | cold     | 10.20 |  16.66 | 18.02 | 18.60 | 120.36 |    3.32 |          3603 / 9 |        3048 | 20507660 |
|    1 | retained |     — |  16.66 | 18.10 | 18.52 |  19.14 |    1.52 |          3600 / 6 |        1628 | 20507660 |
|    2 | cold     |  5.30 |  16.66 | 17.90 | 18.38 |  19.62 |    1.42 |          3603 / 9 |        3048 | 20507660 |
|    2 | retained |     — |  16.68 | 18.02 | 18.28 |  18.92 |    1.34 |          3600 / 6 |        1628 | 20507660 |
|    3 | cold     |  6.68 |  16.66 | 17.94 | 18.60 |  22.34 |    1.44 |          3603 / 9 |        3048 | 20507660 |
|    3 | retained |     — |  16.66 | 18.06 | 18.58 |  19.36 |    1.36 |          3600 / 6 |        1628 | 20507660 |
|    4 | cold     |  5.54 |  16.66 | 18.28 | 18.66 |  22.06 |    1.52 |          3603 / 9 |        3048 | 20507660 |
|    4 | retained |     — |  16.68 | 18.08 | 18.58 |  24.58 |    1.46 |          3600 / 6 |        1628 | 20507660 |
|    5 | cold     | 12.58 |  16.68 | 17.82 | 18.36 |  38.00 |    1.30 |          3603 / 9 |        3048 | 20507660 |
|    5 | retained |     — |  16.66 | 18.06 | 18.62 |  19.82 |    1.24 |          3600 / 6 |        1628 | 20507660 |

## Admission and recovery

Both runs limited concurrent model loads to one, each source, staging and estimated device domain to 65,536 bytes, and each model transfer slice to 4,096 bytes. Idle frames and dormant actor capacity were zero. Each pair reached one concurrent load and lifetime peaks of 572 source bytes, 388 staging bytes, 524 estimated device bytes and 340 admitted bytes per slice. The counters recorded zero refusals and failed loads. The admission cap covers model transfers. The device upload column also includes other writes.

After pair five, each backend destroyed the scene entities, released both model handles, drained the GPU and allowed 62 frames for retirement. Each of 50 subsequent visits recreated the entities and cameras, requested the exact mesh, verified its display and exited. Every exit matched that backend's first drained baseline. Both retained two tracked targets, with two WebGL2 framebuffers and zero WebGPU framebuffers. Tracked textures, buffers, materials, skeletons and live or retiring model source, staging and estimated device bytes all returned to zero.

The mini-game evidence covers local builds. Physical WeChat and Douyin devices, thermal state, driver memory and hardware display intervals were unmeasured. WebKit exposed GPU timestamps on WebGPU. Its WebGL2 context lacked a usable timer query.

## First-use records

The records include frame zero of every window and all changes in requested or displayed levels, program creation and model admission. Frames are zero-based. The first letter is the screen and the second the reverse camera. B means all visible selections used the base. E means at least one selected the exact level. The final column reports elapsed GPU milliseconds or the timing status.

### WebGL2

```csv
pair,trial,frame,requested,displayed,interval_ms,cpu_ms,draws,upload_B,programs,admitted_B,gpu_ms
1,cold,0,BB,BB,69.66,64.88,9,2152,4,184,unsupported
1,cold,91,EB,BB,15.78,2.08,6,248,0,0,unsupported
1,cold,92,EB,EB,16.64,2.94,6,976,0,340,unsupported
1,cold,217,EE,EE,16.58,1.80,6,504,0,0,unsupported
1,cold,225,BE,BE,16.68,1.64,6,760,0,0,unsupported
1,cold,234,BB,BB,16.86,2.04,6,504,0,0,unsupported
1,cold,391,EB,BB,16.50,1.34,6,248,0,0,unsupported
1,cold,392,EB,EB,16.80,1.56,6,976,0,340,unsupported
1,cold,517,EE,EE,16.66,1.46,6,504,0,0,unsupported
1,cold,525,BE,BE,17.48,1.26,6,760,0,0,unsupported
1,cold,534,BB,BB,16.52,1.10,6,504,0,0,unsupported
1,retained,0,BB,BB,16.50,1.12,6,248,0,0,unsupported
1,retained,91,EB,EB,16.68,1.88,6,976,0,340,unsupported
1,retained,217,EE,EE,16.74,1.28,6,504,0,0,unsupported
1,retained,225,BE,BE,15.80,1.20,6,760,0,0,unsupported
1,retained,234,BB,BB,16.66,1.14,6,504,0,0,unsupported
1,retained,391,EB,EB,17.00,1.14,6,760,0,0,unsupported
1,retained,517,EE,EE,16.94,1.48,6,504,0,0,unsupported
1,retained,525,BE,BE,16.70,1.00,6,760,0,0,unsupported
1,retained,534,BB,BB,14.74,1.20,6,504,0,0,unsupported
2,cold,0,BB,BB,21.30,17.02,9,2152,4,184,unsupported
2,cold,91,EB,BB,17.68,3.24,6,248,0,0,unsupported
2,cold,92,EB,EB,16.70,2.98,6,976,0,340,unsupported
2,cold,217,EE,EE,18.02,1.30,6,504,0,0,unsupported
2,cold,225,BE,BE,16.68,1.30,6,760,0,0,unsupported
2,cold,234,BB,BB,16.50,1.22,6,504,0,0,unsupported
2,cold,391,EB,BB,17.02,1.24,6,248,0,0,unsupported
2,cold,392,EB,EB,16.76,1.48,6,976,0,340,unsupported
2,cold,517,EE,EE,17.04,1.00,6,504,0,0,unsupported
2,cold,525,BE,BE,16.68,1.16,6,760,0,0,unsupported
2,cold,534,BB,BB,18.40,1.26,6,504,0,0,unsupported
2,retained,0,BB,BB,16.34,0.94,6,248,0,0,unsupported
2,retained,91,EB,EB,16.84,1.54,6,976,0,340,unsupported
2,retained,217,EE,EE,16.64,0.90,6,504,0,0,unsupported
2,retained,225,BE,BE,16.66,1.16,6,760,0,0,unsupported
2,retained,234,BB,BB,16.68,1.06,6,504,0,0,unsupported
2,retained,391,EB,EB,16.44,1.86,6,760,0,0,unsupported
2,retained,517,EE,EE,15.10,0.96,6,504,0,0,unsupported
2,retained,525,BE,BE,16.68,1.14,6,760,0,0,unsupported
2,retained,534,BB,BB,16.64,0.92,6,504,0,0,unsupported
3,cold,0,BB,BB,18.52,14.12,9,2152,4,184,unsupported
3,cold,91,EB,BB,16.98,2.06,6,248,0,0,unsupported
3,cold,92,EB,EB,17.22,2.20,6,976,0,340,unsupported
3,cold,217,EE,EE,16.66,0.92,6,504,0,0,unsupported
3,cold,225,BE,BE,15.96,0.78,6,760,0,0,unsupported
3,cold,234,BB,BB,17.02,2.08,6,504,0,0,unsupported
3,cold,391,EB,BB,16.68,1.04,6,248,0,0,unsupported
3,cold,392,EB,EB,16.66,1.20,6,976,0,340,unsupported
3,cold,517,EE,EE,16.86,0.96,6,504,0,0,unsupported
3,cold,525,BE,BE,16.66,1.08,6,760,0,0,unsupported
3,cold,534,BB,BB,18.92,1.08,6,504,0,0,unsupported
3,retained,0,BB,BB,16.66,1.02,6,248,0,0,unsupported
3,retained,91,EB,EB,16.74,1.30,6,976,0,340,unsupported
3,retained,217,EE,EE,17.00,1.96,6,504,0,0,unsupported
3,retained,225,BE,BE,16.68,1.66,6,760,0,0,unsupported
3,retained,234,BB,BB,16.76,1.96,6,504,0,0,unsupported
3,retained,391,EB,EB,16.70,1.18,6,760,0,0,unsupported
3,retained,517,EE,EE,17.12,2.46,6,504,0,0,unsupported
3,retained,525,BE,BE,16.56,1.02,6,760,0,0,unsupported
3,retained,534,BB,BB,16.68,0.94,6,504,0,0,unsupported
4,cold,0,BB,BB,16.72,10.52,9,2152,4,184,unsupported
4,cold,91,EB,BB,16.64,1.34,6,248,0,0,unsupported
4,cold,92,EB,EB,16.70,1.46,6,976,0,340,unsupported
4,cold,217,EE,EE,18.12,1.70,6,504,0,0,unsupported
4,cold,225,BE,BE,16.66,1.44,6,760,0,0,unsupported
4,cold,234,BB,BB,16.76,1.20,6,504,0,0,unsupported
4,cold,391,EB,BB,17.30,1.06,6,248,0,0,unsupported
4,cold,392,EB,EB,17.10,1.32,6,976,0,340,unsupported
4,cold,517,EE,EE,16.68,1.10,6,504,0,0,unsupported
4,cold,525,BE,BE,16.84,0.90,6,760,0,0,unsupported
4,cold,534,BB,BB,17.78,1.12,6,504,0,0,unsupported
4,retained,0,BB,BB,16.38,1.12,6,248,0,0,unsupported
4,retained,91,EB,EB,18.18,1.58,6,976,0,340,unsupported
4,retained,217,EE,EE,16.76,1.10,6,504,0,0,unsupported
4,retained,225,BE,BE,16.66,1.24,6,760,0,0,unsupported
4,retained,234,BB,BB,16.88,1.04,6,504,0,0,unsupported
4,retained,391,EB,EB,16.64,1.14,6,760,0,0,unsupported
4,retained,517,EE,EE,16.66,0.90,6,504,0,0,unsupported
4,retained,525,BE,BE,16.66,0.92,6,760,0,0,unsupported
4,retained,534,BB,BB,16.66,1.06,6,504,0,0,unsupported
5,cold,0,BB,BB,17.96,12.96,9,2152,4,184,unsupported
5,cold,91,EB,BB,16.86,1.08,6,248,0,0,unsupported
5,cold,92,EB,EB,16.50,1.62,6,976,0,340,unsupported
5,cold,217,EE,EE,16.68,1.00,6,504,0,0,unsupported
5,cold,225,BE,BE,16.60,0.94,6,760,0,0,unsupported
5,cold,234,BB,BB,16.68,0.88,6,504,0,0,unsupported
5,cold,391,EB,BB,16.40,0.86,6,248,0,0,unsupported
5,cold,392,EB,EB,16.96,1.00,6,976,0,340,unsupported
5,cold,517,EE,EE,16.02,0.98,6,504,0,0,unsupported
5,cold,525,BE,BE,17.08,0.88,6,760,0,0,unsupported
5,cold,534,BB,BB,16.22,0.78,6,504,0,0,unsupported
5,retained,0,BB,BB,16.34,0.86,6,248,0,0,unsupported
5,retained,91,EB,EB,16.72,1.48,6,976,0,340,unsupported
5,retained,217,EE,EE,15.72,1.14,6,504,0,0,unsupported
5,retained,225,BE,BE,16.72,1.00,6,760,0,0,unsupported
5,retained,234,BB,BB,15.10,0.94,6,504,0,0,unsupported
5,retained,391,EB,EB,15.56,1.40,6,760,0,0,unsupported
5,retained,517,EE,EE,18.50,1.08,6,504,0,0,unsupported
5,retained,525,BE,BE,18.36,1.00,6,760,0,0,unsupported
5,retained,534,BB,BB,16.72,0.94,6,504,0,0,unsupported
```

### WebGPU

```csv
pair,trial,frame,requested,displayed,interval_ms,cpu_ms,draws,upload_B,programs,admitted_B,gpu_ms
1,cold,0,BB,BB,120.36,117.80,9,3048,4,184,0.501541
1,cold,91,EB,BB,16.68,2.32,6,888,0,0,0.306667
1,cold,92,EB,EB,16.68,4.52,6,1628,0,340,0.319166
1,cold,217,EE,EE,16.74,1.94,6,1228,0,0,0.291916
1,cold,225,BE,BE,16.88,2.08,6,1484,0,0,0.2955
1,cold,234,BB,BB,17.56,2.10,6,1228,0,0,0.290626
1,cold,391,EB,BB,16.26,1.88,6,888,0,0,0.131042
1,cold,392,EB,EB,18.52,2.36,6,1628,0,340,0.209584
1,cold,517,EE,EE,16.70,1.46,6,1228,0,0,0.292292
1,cold,525,BE,BE,16.68,1.96,6,1484,0,0,0.29325
1,cold,534,BB,BB,16.80,1.58,6,1228,0,0,0.290458
1,retained,0,BB,BB,16.74,1.46,6,888,0,0,0.290124
1,retained,91,EB,EB,16.38,1.84,6,1628,0,340,0.305292
1,retained,217,EE,EE,18.56,1.84,6,1228,0,0,0.293749
1,retained,225,BE,BE,16.66,1.72,6,1484,0,0,0.295
1,retained,234,BB,BB,15.72,1.64,6,1228,0,0,0.291083
1,retained,391,EB,EB,17.52,1.82,6,1484,0,0,0.294292
1,retained,517,EE,EE,16.74,1.26,6,1228,0,0,0.291541
1,retained,525,BE,BE,16.68,1.42,6,1484,0,0,0.293084
1,retained,534,BB,BB,17.52,1.64,6,1228,0,0,0.291875
2,cold,0,BB,BB,16.70,8.24,9,3048,4,184,0.509292
2,cold,91,EB,BB,16.60,1.26,6,888,0,0,0.292375
2,cold,92,EB,EB,16.60,2.70,6,1628,0,340,0.315458
2,cold,217,EE,EE,16.68,1.28,6,1228,0,0,0.293209
2,cold,225,BE,BE,16.66,1.36,6,1484,0,0,0.292583
2,cold,234,BB,BB,15.54,1.22,6,1228,0,0,0.294125
2,cold,391,EB,BB,17.38,1.22,6,888,0,0,0.291708
2,cold,392,EB,EB,15.94,1.68,6,1628,0,340,0.301292
2,cold,517,EE,EE,17.82,1.64,6,1228,0,0,0.2925
2,cold,525,BE,BE,16.68,1.44,6,1484,0,0,0.292958
2,cold,534,BB,BB,16.64,1.38,6,1228,0,0,0.293416
2,retained,0,BB,BB,16.72,0.90,6,888,0,0,0.291792
2,retained,91,EB,EB,16.72,1.90,6,1628,0,340,0.305083
2,retained,217,EE,EE,15.22,1.36,6,1228,0,0,0.291459
2,retained,225,BE,BE,16.66,1.54,6,1484,0,0,0.295085
2,retained,234,BB,BB,16.92,1.58,6,1228,0,0,0.293458
2,retained,391,EB,EB,16.66,2.06,6,1484,0,0,0.296166
2,retained,517,EE,EE,16.84,1.18,6,1228,0,0,0.292999
2,retained,525,BE,BE,18.18,1.20,6,1484,0,0,0.320999
2,retained,534,BB,BB,16.64,1.16,6,1228,0,0,0.291666
3,cold,0,BB,BB,16.70,7.00,9,3048,4,184,0.510793
3,cold,91,EB,BB,16.68,1.62,6,888,0,0,0.293958
3,cold,92,EB,EB,17.78,2.52,6,1628,0,340,0.305542
3,cold,217,EE,EE,16.54,1.56,6,1228,0,0,0.292125
3,cold,225,BE,BE,16.42,1.34,6,1484,0,0,0.298917
3,cold,234,BB,BB,16.64,1.54,6,1228,0,0,0.292125
3,cold,391,EB,BB,16.68,0.78,6,888,0,0,0.293042
3,cold,392,EB,EB,16.64,1.40,6,1628,0,340,0.307084
3,cold,517,EE,EE,16.66,1.28,6,1228,0,0,0.291125
3,cold,525,BE,BE,16.66,1.34,6,1484,0,0,0.291623
3,cold,534,BB,BB,16.64,1.32,6,1228,0,0,0.292458
3,retained,0,BB,BB,16.68,1.14,6,888,0,0,0.290625
3,retained,91,EB,EB,16.68,1.72,6,1628,0,340,0.304
3,retained,217,EE,EE,16.68,1.22,6,1228,0,0,0.292917
3,retained,225,BE,BE,16.70,1.24,6,1484,0,0,0.292041
3,retained,234,BB,BB,16.72,1.26,6,1228,0,0,0.291
3,retained,391,EB,EB,18.54,2.42,6,1484,0,0,0.296708
3,retained,517,EE,EE,16.66,1.36,6,1228,0,0,0.293791
3,retained,525,BE,BE,16.70,1.54,6,1484,0,0,0.292625
3,retained,534,BB,BB,16.68,1.40,6,1228,0,0,0.291917
4,cold,0,BB,BB,14.76,7.84,9,3048,4,184,0.488334
4,cold,91,EB,BB,17.48,1.68,6,888,0,0,0.294082
4,cold,92,EB,EB,15.06,2.46,6,1628,0,340,0.30625
4,cold,217,EE,EE,22.06,1.86,6,1228,0,0,0.293958
4,cold,225,BE,BE,16.64,1.58,6,1484,0,0,0.293501
4,cold,234,BB,BB,16.68,1.46,6,1228,0,0,0.291875
4,cold,391,EB,BB,16.66,1.52,6,888,0,0,0.37596
4,cold,392,EB,EB,16.56,1.78,6,1628,0,340,0.301083
4,cold,517,EE,EE,16.86,1.58,6,1228,0,0,0.296292
4,cold,525,BE,BE,16.66,1.30,6,1484,0,0,0.292458
4,cold,534,BB,BB,17.88,1.50,6,1228,0,0,0.292083
4,retained,0,BB,BB,15.64,0.98,6,888,0,0,0.291958
4,retained,91,EB,EB,18.00,1.90,6,1628,0,340,0.52329
4,retained,217,EE,EE,16.44,1.44,6,1228,0,0,0.431458
4,retained,225,BE,BE,16.44,1.42,6,1484,0,0,0.293751
4,retained,234,BB,BB,15.76,1.38,6,1228,0,0,0.29275
4,retained,391,EB,EB,14.88,2.00,6,1484,0,0,0.29771
4,retained,517,EE,EE,16.68,1.36,6,1228,0,0,0.291792
4,retained,525,BE,BE,18.58,1.44,6,1484,0,0,0.292917
4,retained,534,BB,BB,16.68,1.34,6,1228,0,0,0.301083
5,cold,0,BB,BB,38.00,17.00,9,3048,4,184,0.225501
5,cold,91,EB,BB,16.68,1.24,6,888,0,0,0.132833
5,cold,92,EB,EB,16.92,1.82,6,1628,0,340,0.155373
5,cold,217,EE,EE,16.68,1.28,6,1228,0,0,0.294876
5,cold,225,BE,BE,17.88,1.04,6,1484,0,0,0.303709
5,cold,234,BB,BB,16.76,1.10,6,1228,0,0,0.169249
5,cold,391,EB,BB,18.12,1.36,6,888,0,0,0.292209
5,cold,392,EB,EB,16.02,1.66,6,1628,0,340,0.301875
5,cold,517,EE,EE,15.38,1.22,6,1228,0,0,0.290334
5,cold,525,BE,BE,16.60,1.30,6,1484,0,0,0.189959
5,cold,534,BB,BB,16.16,1.34,6,1228,0,0,0.291541
5,retained,0,BB,BB,16.88,1.10,6,888,0,0,0.161042
5,retained,91,EB,EB,16.66,1.46,6,1628,0,340,0.301625
5,retained,217,EE,EE,15.38,1.18,6,1228,0,0,0.294749
5,retained,225,BE,BE,17.24,1.08,6,1484,0,0,0.272417
5,retained,234,BB,BB,15.34,1.14,6,1228,0,0,0.291458
5,retained,391,EB,EB,16.66,1.78,6,1484,0,0,0.297
5,retained,517,EE,EE,15.30,1.16,6,1228,0,0,0.293042
5,retained,525,BE,BE,16.66,1.38,6,1484,0,0,0.292208
5,retained,534,BB,BB,16.66,1.34,6,1228,0,0,0.292666
```
