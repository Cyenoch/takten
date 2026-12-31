# Tasks

## 1. Frame provenance and capacity (H3, A4)

- [x] 1.1 Extend the App, platform and debug history with request, callback, frame, epoch, step and screen-present attribution. Exercise BUG-010 with an orientation callback, catch-up steps, two offscreen writes and a deliberate duplicate driver. Verify the recorded owners and counts at one timestamp.
- [x] 1.2 Add `frame3D` lookup and disposal. Rewind ten steps, wrap the 600-entry history, pause, reload, stop and restart. Verify retained epochs, expired IDs, identical hashes and RNG, and zero active subscriptions after disposal.
- [x] 1.3 Add owner budget collection for ECS, navigation, AI, physics, animation and presentation. Test PAIN-004 at 1,100 of 1,280, then 96%, 89% and 96%. Verify warning rearming, required and available capacity and rejection of a partial authoritative step.
- [x] 1.4 Implement and document `inspectSnapshot` and `snapshotCost`. Reconcile a partially occupied table, variable raw resource and fixed bytes with the complete image.

## 2. Resource and timing attribution (BUG-001)

- [x] 2.1 Extend frame, pass and UI diagnostics, including physical identities, current readers and optional stack traces. Follow a two-camera shared attachment and a per-frame temporary through draw, post, publication and sample. Match measured backend calls and unique bytes.
- [x] 2.2 Correlate asynchronous timings by frame and generation. Test reversed completion, unsupported timing, disjoint samples, ring overwrite and device loss. Verify disabled collection adds zero readbacks, timing requests and per-object allocations. _(WebGPU hardware readback and controlled disjoint, cancellation, loss, ordering and expiration cases passed. Neither WebGL2 host exposed hardware timers. The disabled light collection profile matched the baseline per-object cost across zero, one, 32 and 256 lights. See verification.md.)_
- [x] 2.3 Trace a held reader through retirement and release. Capture 600 warmed frames and 50 same-page scene cycles, reconcile live counts and heap at equivalent collection points and document which cost belongs to each owner.
- [x] 2.4 Inspect a captured frame with shared instances, a fallback draw and a held second view. Verify the ranked draw and upload counts against renderer submissions, preserve the measured timing scope and document how to locate the source from a capture. _(See verification.md for WebGL2 and WebGPU submission and upload deltas.)_

## 3. Reproducible benchmark adoption (PERF-001 through PERF-010)

- [x] 3.1 Migrate existing timelines and render audit reports to one collector. Verify step-range failures still identify the exact sample and publish the benchmark recipe, source revision, environment, quality and workload digests.
- [x] 3.2 Run at least five warmed rounds of 900 fixed steps, 200 headless frames and 600 rendered frames for applicable hosts. Report mean, nearest-rank percentiles, maximum, median and worst runs. Verify basic counters add at most 0.10 ms median CPU per frame and a degraded workload fails comparison.
- [x] 3.3 Capture 1280 × 720 and high-DPR WebGL2, optional browser WebGPU, WeChat and Douyin results separately. Exercise the ten-minute mobile sequence, record missed periods and mark unavailable hardware or GPU measurements explicitly. _(See [the measurements](verification.md) for WebKit WebGPU and WebGL2 and Chrome software WebGL2 at both DPRs. The owner waived the final physical mobile trial shared with 3.5.)_
- [x] 3.4 Compare 0, 1 and 10-step correction traces with instrumentation disabled. Verify inputs, hashes, events and images, run `bun run check`, `bun run test` and strict OpenSpec validation, and retain the previous benchmark version for reversion. _(Headless input, state, event and sound comparisons passed. The independent spatial fixture reproduced state and pixels after 0, 1 and 10 steps on both backends. See [integration checks](verification.md#integration-checks).)_
- [x] 3.5 Compare matched repetitions within the run in 3.3. Exercise an active stall, a background gap, a quality change and missing temperature data. Check the benchmark report against the captured active intervals and document which comparisons are inconclusive. _(Desktop WebKit WebGPU and runtime controls passed. The [matched playback control](verification.md#matched-playback-control) used an explicit driver suspension. The physical trial covered by the waiver in 3.3 remains unmeasured.)_
