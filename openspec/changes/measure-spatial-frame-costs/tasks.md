# Tasks

## 1. Frame provenance and capacity (H3, A4)

- [ ] 1.1 Extend the App, platform and debug history with request, callback, frame, epoch, step and screen-present attribution. Exercise BUG-010 with an orientation callback, catch-up steps, two offscreen writes and a deliberate duplicate driver. Verify the recorded owners and counts at one timestamp.
- [ ] 1.2 Add `frame3D` lookup and disposal. Rewind ten steps, wrap the 600-entry history, pause, reload, stop and restart. Verify retained epochs, expired IDs, identical hashes and RNG, and zero active subscriptions after disposal.
- [ ] 1.3 Add owner budget collection for ECS, navigation, AI, physics, animation and presentation. Test PAIN-004 at 1,100 of 1,280, then 96%, 89% and 96%. Verify warning rearming, required and available capacity and rejection of a partial authoritative step.
- [ ] 1.4 Implement and document `inspectSnapshot` and `snapshotCost`. Reconcile a partially occupied table, variable raw resource and fixed bytes with the complete image.

## 2. Resource and timing attribution (BUG-001)

- [ ] 2.1 Extend frame, pass and UI diagnostics, including physical identities, current readers and optional stack traces. Follow a two-camera shared attachment and a per-frame temporary through draw, post, publication and sample. Match measured backend calls and unique bytes.
- [ ] 2.2 Correlate asynchronous timings by frame and generation. Test reversed completion, unsupported timing, disjoint samples, ring overwrite and device loss. Verify disabled collection adds zero readbacks, timing requests and per-object allocations.
- [ ] 2.3 Trace a held reader through retirement and release. Capture 600 warmed frames and 50 same-page scene cycles, reconcile live counts and heap at equivalent collection points and document which cost belongs to each owner.

## 3. Reproducible benchmark adoption (PERF-001 through PERF-010)

- [ ] 3.1 Migrate existing timelines and render audit reports to one collector. Verify step-range failures still identify the exact sample and publish the benchmark recipe, source revision, environment, quality and workload digests.
- [ ] 3.2 Run at least five warmed rounds of 900 fixed steps, 200 headless frames and 600 rendered frames for applicable hosts. Report mean, nearest-rank percentiles, maximum, median and worst runs. Verify basic counters add at most 0.10 ms median CPU per frame and a degraded workload fails comparison.
- [ ] 3.3 Capture 1280 × 720 and high-DPR WebGL2, optional browser WebGPU, WeChat and Douyin results separately. Exercise the ten-minute mobile sequence, record missed periods and mark unavailable hardware or GPU measurements explicitly.
- [ ] 3.4 Compare 0, 1 and 10-step correction traces with instrumentation disabled. Verify inputs, hashes, events and images, run `bun run check`, `bun run test` and strict OpenSpec validation, and retain the previous benchmark version for reversion.
