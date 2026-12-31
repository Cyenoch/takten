# Spatial frame cost capture

Collected December 31, 2026 on Apple M5 Pro, Darwin 27.2.0 arm64 and Bun 1.5.0 in the integration checkout based on `599c22eead8e43ff938f40167145a02c92534060`. These results include local changes. Compare paired runs within one environment only.

## Reproduction

Run each command at the repository root. The pixel runner prints the per-round reports, separate cold startup duration, step and interval distributions, workload digests, missed periods and optional GPU measurements. It times the CPU window before asking for a GPU sample.

```sh
bun packages/features/debug/bench/spatial.bench.ts
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-frames --chrome --perf
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-frames --perf
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-frames --webgpu --perf
bun packages/backends/render-pixi/pixels/run.ts stats-retained-target --chrome --perf
bun packages/backends/render-pixi/pixels/run.ts spatial-debug --chrome
bun packages/backends/render-pixi/pixels/run.ts spatial-debug --webgpu
```

The `spatial-frame-costs-v1` recipe uses seed 42, 32 visible units, high quality and five warmed rounds alternating both orders of collection. Each window includes 900 fixed steps. The two workloads exercise different entry points.

- Headless development build, lockfile SHA-256 `79dd8607158456c8aaeb7e8ed486a01b853214c658b32421b74d5003039b5134`. Each round measures 200 headless frames and 1,000 checkpoint cycles. Input `1550eebc`, layout `e5f8e8bc`, world state `502b2455`, 94 collisions and 94 events with digest `b51feed5`. The frame replay submits 32 quads and includes one step per frame. Collection uses the Debug plugin.
- Browser production fixture, lockfile SHA-256 `ac5a409339db4747657a60b587791e29250fb6956a39d717183857f4e6975608`. Each window warms 30 frames then measures 600 calls to `app.frame(0)` separately from simulation. Input `c2e56957` moves 32 orthographic boxes, with zero collisions or events. Final Z coordinates hash to `820b3061`. The screenshot resampled to 1280 × 720 hashes to `67ba4e04` in each window. Chrome 159 SwiftShader WebGL2 uses layout `552ad9bf`. WebKit 605.1.15 WebGL2 and WebGPU use `1bad57c3`. Collection uses `render.collectStats()`. Physical outputs are 1280 × 720 at 1x and 2560 × 1440 at 2x.

## CPU frame time in milliseconds

Each cell lists mean, nearest-rank p50, p95, p99 and maximum for one round. Runs are ranked by frame p50, breaking ties with p95 and maximum. Delta compares the two median runs' p50 values before rounding. The 0.10 ms budget passed in every pairing. WebKit WebGPU at 1x reached the threshold.

| Host          | Counters | Median run                                     | Worst run                                      | Delta    |
| ------------- | -------- | ---------------------------------------------- | ---------------------------------------------- | -------- |
| Bun           | off      | 3 · 0.0263 / 0.0187 / 0.0430 / 0.0895 / 0.9109 | 1 · 0.0349 / 0.0247 / 0.0446 / 0.1298 / 1.1687 | —        |
| Bun           | on       | 1 · 0.0393 / 0.0291 / 0.0528 / 0.1217 / 1.2000 | 3 · 0.0496 / 0.0327 / 0.0743 / 0.2752 / 1.4855 | 0.010458 |
| Chrome GL 1x  | off      | 2 · 0.4422 / 0.4300 / 0.5750 / 0.7050 / 0.8250 | 1 · 0.4674 / 0.4600 / 0.6000 / 0.7200 / 1.2150 | —        |
| Chrome GL 1x  | on       | 2 · 0.4903 / 0.4700 / 0.6650 / 0.8550 / 1.9300 | 1 · 0.5841 / 0.5150 / 0.8850 / 1.8200 / 7.6950 | 0.040000 |
| Chrome GL 2x  | off      | 2 · 0.4279 / 0.4300 / 0.5200 / 0.6400 / 0.7100 | 1 · 0.4448 / 0.4400 / 0.5250 / 0.5850 / 2.4050 | —        |
| Chrome GL 2x  | on       | 3 · 0.4749 / 0.4700 / 0.6100 / 0.8450 / 1.1750 | 2 · 0.5168 / 0.5100 / 0.7000 / 0.8400 / 1.1500 | 0.040000 |
| WebKit GL 1x  | off      | 2 · 0.7325 / 0.6400 / 1.3200 / 1.5200 / 1.6800 | 1 · 0.9300 / 0.8400 / 1.5600 / 1.7200 / 1.9800 | —        |
| WebKit GL 1x  | on       | 5 · 0.7559 / 0.6400 / 1.3000 / 1.5000 / 1.7200 | 1 · 0.9077 / 0.7400 / 1.7200 / 1.9600 / 2.1800 | 0.000000 |
| WebKit GL 2x  | off      | 3 · 0.7316 / 0.6400 / 1.2000 / 1.3600 / 1.5200 | 1 · 0.7881 / 0.7000 / 1.5000 / 1.7600 / 1.9000 | —        |
| WebKit GL 2x  | on       | 3 · 0.6737 / 0.6600 / 0.8600 / 1.1600 / 1.5600 | 1 · 0.7560 / 0.7000 / 1.2400 / 1.6200 / 1.8400 | 0.020000 |
| WebKit GPU 1x | off      | 4 · 0.5856 / 0.5800 / 0.7400 / 0.8400 / 0.9400 | 1 · 0.7698 / 0.7400 / 1.0800 / 1.3400 / 1.8600 | —        |
| WebKit GPU 1x | on       | 1 · 0.6847 / 0.6800 / 0.9000 / 1.0800 / 1.3600 | 5 · 0.9448 / 0.9200 / 1.4800 / 1.6800 / 1.9400 | 0.100000 |
| WebKit GPU 2x | off      | 4 · 0.7119 / 0.6400 / 1.2400 / 1.4400 / 1.5800 | 2 · 0.8029 / 0.7000 / 1.3800 / 1.5600 / 1.8000 | —        |
| WebKit GPU 2x | on       | 4 · 0.7539 / 0.7000 / 1.2400 / 1.5600 / 1.9000 | 1 · 0.9345 / 0.8000 / 1.6000 / 1.7800 / 1.8800 | 0.060000 |

## Browser timing evidence

Missed share is the fraction of 600 callback intervals longer than 33.34 ms in the median run. GPU values are medians of ten separate diagnostic frames per resolution. A frame uses the union of hardware intervals. Individual stages can overlap, and additional work can occur outside them.

| Host          | Cold prepare + frame (ms) | Missed off / on | GPU frame / opaque / post (ms) |
| ------------- | ------------------------- | --------------- | ------------------------------ |
| Chrome GL 1x  | 221.725                   | 0.67% / 0.33%   | Unsupported                    |
| Chrome GL 2x  | 186.990                   | 87.50% / 89.50% | Unsupported                    |
| WebKit GL 1x  | 47.760                    | 0.00% / 0.00%   | Unsupported                    |
| WebKit GL 2x  | 27.560                    | 0.00% / 0.33%   | Unsupported                    |
| WebKit GPU 1x | 34.740                    | 0.00% / 0.00%   | 0.2221 / 0.0669 / 0.0989       |
| WebKit GPU 2x | 20.880                    | 0.00% / 0.00%   | 0.6888 / 0.2015 / 0.3579       |

WebGL2 exposed no timer extension on either browser. Chrome had no WebGPU adapter. WebKit WebGPU used hardware timestamp queries. Thermal data, a device with the WebGL timer extension and ten-minute physical WeChat and Douyin runs remain unavailable.

## Cost with diagnostics off

Compared the same `ViewLights` workload on the removal branch at `5766e03f` and the integrated renderer in Bun 1.5.0 on macOS arm64. A positive control captured the decisions for 256 point lights. With collection off, each case warmed up for 2,400 views, settled at the target count and sampled 64 views. The object counts below subtract the cost of an empty `bun:jsc` heap sample after collection.

| Lights per view | Hidden by layer | Outside frustum | Ranked, baseline | Ranked, integrated |
| --------------: | --------------: | --------------: | ---------------: | -----------------: |
|               0 |               0 |               0 |               64 |                 64 |
|               1 |               0 |               0 |              128 |                128 |
|              32 |               0 |               0 |            2,112 |              2,112 |
|             256 |               0 |               0 |           16,448 |             16,448 |

Both versions allocate one ranking object per eligible light and one result per view. The integrated path created two functions per ranked view, up from one, independent of light count. The per-light difference was zero. Layer and frustum exclusions had zero observed growth on both versions. These are JavaScript heap observations of light submission. Separate counter tests cover query creation, readback, interruption and disjoint results.

## Lifetimes and replay

The Chrome fixture produced two writes and two readers without framebuffer churn for 600 frames. Resizing the named output on another 600 frames produced 600 creations and 600 releases with a resolved allocation site. The camera owns the output, the compositor owns its post target, and the WebGL backend owns the corresponding framebuffers. The two sprite readers share output storage. The independent ledger test holds a reader across retirement and verifies final release. The two-camera and UI batch test checks shared storage against submissions.

Each of 50 same-page cycles destroys the producing camera, source sprite and both consumers, draws the empty scene and recreates those entities. The host camera, asset service and App stay alive. Both measurement points followed 62 settling frames and the same browser memory API. Live targets and framebuffers returned to two each and teardown released all traced framebuffers. JS heap moved from 57,108,175 to 57,259,652 bytes and page memory from 84,096,338 to 84,250,483 bytes. These snapshots show a small positive delta and do not establish its cause.

Headless delayed-input runs check confirmed input, state, event order and audio at correction depths 0, 1 and 10. The browser fixture separately renders an incorrect pose, restores a snapshot and replays each depth without instrumentation. The resulting state and pixels matched the confirmed frame in WebGL2 and WebGPU. Comparator tests reject missing units, collisions, samples or resolution. Keep the base revision for reproducing the earlier headless benchmark.

## Work retained across views

The integration probes counted submitted geometry and live attachment descriptors before and after the changes. The byte totals estimate storage from format, extent and sample count. These probes used a command sink or a diagnostic device. Browser pixel checks separately exercised the real backends.

| Workload                                                                | Measure                                              |        Before |       After |
| ----------------------------------------------------------------------- | ---------------------------------------------------- | ------------: | ----------: |
| 60 viewport widths from 1,920 to 1,861 at height 1,080, Pixelate, DPR 2 | Live targets at frame 60                             |            60 |           1 |
| Same Pixelate run                                                       | Estimated intermediate bytes                         | 3,920,140,800 |  64,316,160 |
| Same widths, Bloom, DPR 1                                               | Live targets at frame 60                             |           124 |           7 |
| 1,920 × 1,080, DPR 2, 4× MSAA, no live write to spatial color           | Estimated intermediate bytes with an empty extension |   634,110,048 | 302,334,048 |
| Four disjoint views of 250 sprites each                                 | Sprite quads per frame on each backend               |         4,000 |       1,000 |
| One refreshed view and three held views                                 | Sprite quads per frame on each backend               |         1,000 |         250 |
| Distant normal map outside the main camera, high quality, DPR 2         | Main camera lighting intermediates in bytes          |    99,532,800 |  16,588,800 |
| Four frozen 1,024 × 1,024 spatial targets, 4× MSAA                      | Transient storage in MiB                             |           256 |           0 |

At frame 60 the seven Bloom targets occupied 21,439,824 bytes. The viewport results held at frame 122. A culled extension and a final-output-only extension matched the empty extension. A live scene-color writer still received its full-size multisampled target. Native sprite command data for four disjoint views fell from 864,000 to 216,000 bytes.

The four frozen pictures retained 16 MiB of output storage. With 2,000 boxes, the CPU probe recorded zero object visits and zero spatial submissions both with no camera and with one frozen camera. The active one- and two-camera controls each visited 2,000 boxes. Returning to 3D after one or six 2D frames compiled zero new programs on WebKit WebGL2, WebKit WebGPU and Chrome WebGL2.

The regression cases live in `renderGraph.test.ts`, `spriteViews.test.ts`, `nativeRender.test.ts` and `three/models.test.ts`. The pixel groups `spatial-lighting-views`, `spatial-pick-held`, `spatial-streaming` and `spatial-ripples` cover re-entry, visible output, picking, detail lifetime and a collapsed canvas.

## Locating spatial submission costs

On December 31, 2026 the integration checkout was based on `aec5969fd7956ac2419986f703b05b9f5777a43b` with local changes. The lockfile SHA-256 was `7d87e303349b658a91cbec6b35b46ba965c9018beeb9f0d74d1845886e2a4b8a`. Only the new controls below ran for this measurement. The five-round baseline above retains its original revision.

```sh
bun packages/backends/render-pixi/pixels/run.ts spatial-submission-costs --chrome
bun packages/backends/render-pixi/pixels/run.ts spatial-submission-costs --webgpu
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-repetitions --webgpu --perf
```

In a rendered audit, find the camera by `world`, `camera`, `seat` and `target` in `summary.spatialGroups`. The text report prints the leading three rows from each ranking. For a captured diagnostic, call `rankSpatialGroups(view)` on the corresponding `diagnostic.spatial.views` entry. The original `batches` stay in submission-report order. `byDraws` lists submitted rows and `byUploadedBytes` lists those with positive uploads. Ties use ascending group key. A group can appear in both lists. Count it once when reconciling work.

Follow `model` to the captured asset path. Mixed or unknown sources retain the group key. Individual fallback rows include the reason and use the original entity key, which can recur for distinct mesh parts. `instances` describes the batch membership. For an indirect submission the GPU may reject members after encoding. Pass and stage durations remain on `diagnostic.passes`.

The 480 × 160 pixel control drew five copies of the three-part `tricolor.glb` fixture on the main camera. Four shared models produced six two-instance submissions across two layers. A negative scale produced three individual submissions with the reflected-transform fallback. The second camera drew just the first layer in three submissions, then held its image with empty rankings. Both backends passed the pixel, ownership and submission checks. Hiding the reflected model removed three draws. Hiding all five removed nine, leaving two other draws in the frame. Moving one model changed three 64-byte matrix rows. Both observed upload deltas equalled the ranked 192 bytes.

| Desktop backend           | API draws | Frame upload, moving / steady (bytes) | Timed passes |
| ------------------------- | --------: | ------------------------------------: | -----------: |
| Chrome SwiftShader WebGL2 |        11 |                             304 / 112 |  Unsupported |
| WebKit WebGPU             |        11 |                             560 / 368 |            1 |

## Matched playback control

Supply chronological `mobileRepetitions` to `createBenchmarkReport` or inspect a single run with `compareMobileRepetitions`. Mark warmup, complete and incomplete segments explicitly. Record foreground intervals in milliseconds. At a host suspension or device loss, replace the spanning interval with its reason, gap duration and time from re-entry to the first submitted frame. Start a new repetition at the next replay boundary. The report records the interruption position and keeps foreground samples from incomplete repetitions in the active totals. A long interval alone stays active.

The desktop WebKit WebGPU control used the Apple M5 Pro and Bun 1.5.0 at 1280 × 720, DPR 1 and medium quality. After 30 warmup frames, each repetition restored the same world and played 60 actions on 32 visible boxes, seed 42. The input digest was `1b877952`, layout `10c3ab1b` and final world hash `83901b4c`. There were zero collisions and events. The control checked every window against independently sorted requestAnimationFrame deltas.

| Repetition     | Active intervals | p95 (ms) | Maximum (ms) | Over 33.34 ms |
| -------------- | ---------------: | -------: | -----------: | ------------: |
| First complete |               60 |    17.40 |        17.58 |        0 / 60 |
| Interrupted    |               60 |    17.54 |       100.02 |        1 / 60 |
| Last complete  |               60 |    17.32 |        17.58 |        0 / 60 |
| All active     |              180 |    17.52 |       100.02 |       1 / 180 |

The fixture deliberately delayed a foreground callback and separately suspended its own driver after sample 30 of repetition 2. The 175.40 ms simulated background gap and 10.02 ms re-entry were reported separately. The comparison of repetitions 1 and 3 yielded a p95 delta of −0.08 ms and an unchanged share above two periods. Temperature was unavailable. These observations establish no thermal cause.

A fourth playback at low quality returned an inconclusive comparison against the first. Runtime tests also cover device loss, missing complete repetitions, changed resolution, inputs and visibility, and temperature evidence. The project owner waived the remaining physical mobile trial for this change. Both tasks 3.3 and 3.5 use that trial. Ten-minute WeChat and Douyin runs, OS background transitions and device temperatures remain unmeasured.

## Integration checks

The full integration run used `bun run test --parallel=1 --max-concurrency=1`. The workspace passed 8,597 tests, the editor passed 1,234 and the Effect checks passed four. All 18 environment-specific skips passed in separate runs using the native release library, PostgreSQL with Redis, RustFS and a case-sensitive Linux filesystem.

Later revisions of the asset, renderer and editor paths passed a 583-test focused run. The spatial pixel suite passed 2,003 checks on WebKit WebGL2, 1,940 on WebKit WebGPU and 1,999 on Chrome WebGL2. These are check counts for separate backends. The integration checks also passed `bun run check`, strict OpenSpec validation and package verification for 64 tarballs.
