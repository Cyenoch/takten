# Glass Guardian qualification

Measured on 2026-12-23 on Apple M5 Pro, Darwin 27.2 arm64 and Bun 1.5.0. See the [game and commands](../../../../examples/vfx/README.md) and [fixture](../../../../packages/backends/render-pixi/pixels/encounterPerf.ts). Seed 42 drives a moving shield, vortex, sword, two lightning branches, gravity well and defeat. All four browser runs used fixture build `1f0e3a9c088b1b11`. The fixture uses the release asset pipeline and a separate test entry point.

## Replay

The headless reference contains 720 encounter steps and 280 further steps for six isolated actions and reset. All 1,000 hashes and all 19 event payloads matched in editor Play and its restart, Chrome and WebKit on both graphics backends, and the WeChat and Douyin simulators. Browser and simulator comparisons cover effects both enabled and disabled. The 720-step state hash was 3384097462 and the final reset hash was 2730085933. The editor also passed a live keyboard run. Eight pairs of game regions matched pixel for pixel across editor restarts.

## Frame intervals

The recorded development browser was hardware-accelerated Chrome 159.0.8154.113 with Metal. Apple WebKit 605.1.15 was checked separately. Browser tests ran at high quality. The low profile ran in WeChat DevTools 2.02.2608080 (wx) and Douyin DevTools 4.5.7 (tt). These two measurements cover desktop simulators. Phone performance remains unmeasured.

All times are milliseconds at 1280 × 720. Each group measures 600 intervals after 120 warm-up callbacks. The first three percentiles and CPU p95 describe the first run. The final column counts intervals over 25 ms across all runs of that row. A dash indicates an unavailable measurement.

| Host       | Effects |   p50 |   p95 |   p99 | Repeat p95 | CPU p95 | GPU p95 | Sync p95 | >25 ms |
| ---------- | ------- | ----: | ----: | ----: | ---------: | ------: | ------: | -------: | -----: |
| metal-gl   | off     | 16.67 | 16.67 | 16.67 |      16.67 |    1.22 |    2.82 |     3.57 |      0 |
| metal-gl   | on      | 16.67 | 16.67 | 16.67 |      16.67 |    2.90 |    2.40 |     3.22 |      0 |
| metal-gpu  | off     | 16.67 | 16.67 | 16.67 |      16.67 |    1.21 |    0.20 |     1.26 |      0 |
| metal-gpu  | on      | 16.67 | 16.67 | 16.67 |      16.67 |    2.64 |    2.36 |     4.16 |      0 |
| webkit-gl  | off     | 16.66 | 18.04 | 18.46 |      17.88 |    1.56 |       — |     2.76 |      0 |
| webkit-gl  | on      | 16.66 | 17.94 | 18.58 |      18.02 |    3.36 |       — |     4.28 |      2 |
| webkit-gpu | off     | 16.66 | 17.90 | 18.24 |      18.06 |    1.80 |    0.53 |     2.88 |      0 |
| webkit-gpu | on      | 16.66 | 18.04 | 18.62 |      17.96 |    2.70 |    0.54 |     5.34 |      1 |
| wx         | off     | 19.60 | 21.30 |    22 |          — |    2.70 |       — |        — |      0 |
| wx         | on      | 20.20 | 22.70 | 24.90 |          — |    4.10 |       — |        — |      4 |
| tt         | off     | 19.80 | 21.90 | 22.70 |          — |    3.80 |       — |        — |      0 |
| tt         | on      | 19.90 | 21.50 | 22.10 |          — |    5.30 |       — |        — |      0 |

Chrome met the 16.7 ms rounded p95 target on both backends. WebKit exceeded it, with idle callback p95 of 17.80 and 17.92 ms on WebGL2 and WebGPU respectively. The default software Chrome run also missed the target (133.33 ms WebGL2 p95). Both simulator p95 values met the 33.3 ms low-profile target.

GPU and wait times come from a separate 60-step diagnostic. WebGL2 measures elapsed query time around the frame and a one-pixel synchronous read. WebGPU measures the union of timestamped render passes and a queue completion wait. Compute passes fall outside that timestamp range. GPU time, CPU submission and synchronization can overlap. Overdraw and device-wide memory were unavailable.

## Resource and image checks

- At step 60 with effects enabled, WebGL2 issued 222 draws and WebGPU issued 224. Each captured the view once. Accounted 3D targets were 25,935,872 and 31,907,888 bytes respectively. The WebGPU field plan accounted for 2,285,616 bytes and particle compute for 82,424 bytes. The no-effects group captured no scene color.
- After device loss the pending pick was stale, all pixel channels and the step hash matched, and WebGPU reconstructed 56 field steps. Live resource counts stayed bounded over 30 seconds of continuous emission and ten resets.
- The 128² jet reduced RMS divergence from 0.013963 to 0.003172 with zero normal speed at closed faces. The 32³ heat source raised the density center from 7.744 to 13.794. A separate 65,536-particle profile replaced 17 particles, exercised two cameras and compared 60 ticks with CPU results.
- The reviewed 24-frame plume occupies 342,579 PNG bytes and 7,548,336 decoded RGBA8 bytes. The release retains the six-unit orthographic span. A same-camera comparison of all 24 playback frames found a maximum alpha difference of one code value.

## Releases and evidence

The frozen workspace passed 7,711 tests with 16 skips using `bun run test --timeout=20000`. It excluded the repository's recursive self-link. The shared checkout's `bun run check` reported three unformatted motion files under `examples/frostline/motions`. Formatting those files in the isolated copy allowed all six check stages to pass. The shared originals belong to a separate change.

The paired CLI builds in the frozen workspace produced identical file bytes within each target. The recorded build IDs were `50c38beef70514e1` (Web), `146f3933949200d8` (WeChat) and `c7265cad0cfb551d` (Douyin). Web occupied 4,458,760 bytes, WeChat 3,574,044 and Douyin 3,573,022. Summing individually gzipped files gives 1,549,032, 1,295,996 and 1,295,610 bytes respectively. The reviewed atlas bytes matched the source in all three. Mini-game releases omit the live volume and compute particle path.

A separate clean installation of the VFX-only changes passed all six check stages, 200 focused tests and 21 WebKit WebGL2 encounter checks. Its Web, WeChat and Douyin builds occupied 4,458,585, 3,573,922 and 3,572,900 bytes respectively. All three retained the corresponding asset and content hashes from the paired runs.

Local evidence lives under `examples/vfx/dist`. The `evidence` directory holds build receipts, file digests and per-host `encounter.json` reports with captures. The `gl` and `gpu` directories contain the isolated effects. The `hosts` directory holds simulator screenshots and reports. Simulator cadence and deterministic traces used separate instrumented copies of the game loop with one fixed step per callback. Native-size captures used 844 × 390 and 852 × 393 logical pixels at 2× density. The `editor-evidence` directory includes the Play recording patch, inputs, screenshots and verification script.
