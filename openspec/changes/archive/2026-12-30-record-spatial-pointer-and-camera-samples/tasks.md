# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for task 3.4. The notes below preserve the original test results and any measurements still outstanding at closure.

P0 #10 · F1–F2 · REQ-027, REQ-028, PAIN-002. REQ-031 consumes the published projection in #11.

## 1. Publish camera samples

- [x] 1.1 Extend shake metadata, API and calibrated rig limits. Verify two Worlds with colliding IDs, a texture camera, near-plane collision, both clocks, disablement during recovery and no stale trauma after a seek. (“Same numeric camera in two Worlds”, “Hold and reduce motion”)
- [x] 1.2 Add unclipped projection and reuse it in the clipped helper. Verify both projections and all six classifications with logical viewport coordinates under offset and density changes. (“Distinguish lateral clipping”)
- [x] 1.3 Bind visibility to successful publication. Check nonuniform boxes, camera inside, near crossing, masks, explicit targets, exit ordering, slot reuse, restore and unsubscribe. Measure 200 static notifiers across two views against 0.15 ms per frame. (“Near-plane box and split views”, “Replace an observed subject”)

## 2. Encode the optional pointer

- [x] 2.1 Document and implement the v5 signature, canonical plane and per-seat offsets. Inspect real byte fixtures for ray, point and simultaneous planar fields. Compare disabled v4 stride, bytes and history size byte for byte. (“Inspect both layouts”)
- [x] 2.2 Route after UI selection and expose all pointer readers. Test edges, overlaps, orthographic and perspective round trips within 1 mm, texture exclusion, both dimensional options, missing views, capture cancellation and clipped plane misses. (“Aim through a split inset”, “Clear an unusable sample”)
- [x] 2.3 Validate layout and blocks on remote and tool ingestion. Exercise wrong tags, padding, nonfinite payloads, negative zero canonicalization, direction tolerance, clip bounds and incompatible planes before any seat publishes. (“Reject malformed input”)

## 3. Replay, migrate and qualify

- [x] 3.1 Wire live suspension, explicit pick commands and editor and MCP injection to the recorded boundary. Seek during a pending pick, resume and verify each command runs once and late samples are discarded. (“Pick during live play”, “Pick crosses a seek”, “Suspend a pending pointer”)
- [x] 3.2 Update net, server, replay, inspection and editor checkpoints together. Reassemble two seats for 900 steps, compare every headless and corrected hash, then verify incompatible histories leave the current state intact. (“Replay a split-screen shot”, “Restore an incompatible input history”)
- [x] 3.3 Migrate Frostline pointer and grenade aiming, refresh recordings and generated references and remove duplicate projection math. Exercise stick and touch aiming, camera rotation, menus, Lampwright and applicable Eggsplode planar inputs. _(Note: `examples/eggsplode` is not present in this repository; Frostline and Lampwright are verified.)_
- [x] 3.4 Build Web, WeChat and Douyin and compare logical samples for WebGL2 and opt-in browser WebGPU. Replay the same bytes through pause and 0, 1 and 10-step corrections. Run `bun run check`, `bun run test` and strict OpenSpec validation. _(Verified: Web/WeChat/Douyin Frostline builds, pause + 0/1/10-step rollback replay, `bun run check`, 446 targeted tests, and strict OpenSpec validation. Remaining: live browser WebGL2 vs opt-in WebGPU comparison and full workspace `bun run test`.)_
