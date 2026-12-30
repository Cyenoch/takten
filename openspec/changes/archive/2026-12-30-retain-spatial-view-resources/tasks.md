# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for task 4.2. The notes below preserve the original test results and any measurements still outstanding at closure.

## 1. Attribute and retain attachments (B1, BUG-001, PERF-005)

- [x] 1.1 Trace actual creation and deletion sites using change 01 across draw, post, publication, sample and refresh. Reproduce the 256-square one-pass workload and record baseline writes, live readers and backend calls. WebKit WebGL2, `stats-retained-target`, before changes: two live FBOs (camera output and graph picture), two color passes, one screen reader, zero FBO creates/deletes over 600 warmed frames. Pixi 8.23 aliases the single-sample resolve FBO, so count distinct deleted handles.
- [x] 1.2 Extend graph and pool keys and document attachment descriptors. Alternate equal-size faces, mip levels, sample counts and planar insets. Verify isolated reference pixels, restored device state and rejection of cyclic producers.
- [x] 1.3 Implement version leases for held targets, picks and in-flight commands. Exercise simultaneous readers, refresh failure, resize, loss and recovery. Verify valid previous pixels or explicit unavailability and one retirement per allocation.
- [x] 1.4 Eliminate measured steady-state churn. Verify at most two full color writes plus screen composition, zero warmed framebuffer creates or deletes for 600 frames, and baseline live counts after 50 cycles and teardown.

## 2. Preserve texture semantics (BUG-004)

- [x] 2.1 Share compatible color storage and isolate sampler state. Verify separate wrap modes, a 64 MiB base and at most 86 MiB including mips for a standalone 4096-square RGBA8 source.
- [x] 2.2 Cache required eight-bit conversions by role, region and version. Test rotated trim, orientation, masks, translucent edges, dirty versions and simultaneous held reads. Publish distinct scratch, mip and environment estimates in the resource report.

## 3. Retain actors and batches (B4, BUG-003, PERF-004, PERF-007)

- [x] 3.1 Implement and document actor state and bounded dormant eviction. Toggle 32 actors 100 times under two cameras. Verify no warm skeleton reclones, no hidden uploads, valid secondary-view poses and zero spatial and shadow draws on a hidden-world title.
- [x] 3.2 Exhaust actor, upload and material budgets and cancel a load during source replacement. Verify deterministic victim selection, valid surviving leases, no stale resurrection and release of private data after teardown.
- [x] 3.3 Retain geometric instance capacity and pick mappings. Alternate 63 and 65 plants, reuse an ID slot and sustain low occupancy for 120 frames. Verify a single growth and accurate capacity, uploads and identity.
- [x] 3.4 Batch adjacent compatible transparent runs after per-view ordering. Compare 98 alternating blended objects with individually drawn reference pixels and picks in both directions. Verify explicit fallback evidence for incompatible transforms and skinning.

## 4. Integrate the renderer

- [x] 4.1 Retire Frostline proxy pools as change 02 bindings take ownership. Replay the 720p trace and meet idle, combat and cutaway means of 65, 90 and 95 draws or fewer with matching workload and quality.
- [x] 4.2 Exercise planar and mixed targets, affected Eggsplode paths, Web, WeChat and Douyin WebGL2, optional browser WebGPU and headless inspection. Check full-resolution captures and matched device recreation. Run `bun run check`, `bun run test` and strict OpenSpec validation.

## Verification notes

- WebKit WebGL2 passed 193 spatial checks and WebGPU passed 195. The WebGL2 attachment probe alternates cube faces, array layers and mip levels with planar composition. The graph tests distinguish single-sample and 4× storage. The device suites cover failed refresh, concurrent readers, frozen picks, loss during upload and recovery. The 256-square trace retained its original two writes and two live FBOs, with zero create/delete calls over 600 warmed frames and balanced resize churn across 50 cycles.
- The 4096-square clamp/repeat test sampled blue, red and blue from one RGBA8 image. Estimated storage was 64 MiB plus 21.33 MiB of mips. Rotated and trimmed handles for the same atlas region shared a conversion. A retained reader saw the old version through an update.
- The 32-actor test uses 100 hide/reveal cycles and two camera masks. Count, age and byte pressure evict dormant actors. The title trace had zero spatial views and palette uploads. The model tests cover delayed decode, replacement, destruction during staging and last-reader disposal. Unused surface bindings retire immediately. The upload policy stages complete images and geometry, permitting one oversized indivisible upload on an otherwise empty frame. The Fox camera and its frozen portrait complete in two cold frames, including after device loss.
- Capacity grew once from 64 to 128 and shrank after 120 consecutive low frames. The 128-prop device test reported 8,192 bytes initially, zero when stationary and 64 after one move. The 98-plane test matched individual pixels and picks for opposite cameras and reversed camera submission. The separate posed Fox test verifies the skinning fallback.
- Change 02 already replaced the manual relay placement proxies with authored bindings. Dynamic supplies and effects remain game-owned. The 32-player Frostline run used a local scripted 1280×720 WebGL2 high-quality replay with seed 42. Start with Enter, idle for 30 samples, move south for 15 frames, fire west while moving west for 37 samples, then move north for 35 frames and sample 60 more. Count cutaways only when two spatial views draw. Mean total draws were 54.17 idle, 87.59 combat and 91.64 cutaway (55 samples). Mean spatial instances were 67, 88.22 and 101.58, and triangles were 77,899, 84,740 and 85,892. The 129 sampled step hashes and tiers matched the pre-optimization replay. Four 1280×720 captures were byte-identical across the UI batching change.
- Before review, the targeted suite passed 341 tests and the separate graphics3d package passed 15. The planar UI pixel suite passed seven checks on each backend. The WebGL2 encounter passed 21 checks, including 30 seconds of sustained effects, ten resets and device recovery. Eggsplode's portrait lifecycle test passed 51 assertions. The mini-game tests use simulated WeChat and Douyin hosts. Physical mobile GPU behavior is unverified. Repository checks and strict validation passed. The coordinator stopped the branch-wide run for a shared milestone run on main. Before interruption a CLI connection reset passed in isolation, and the desktop packaging and model dev-server tests timed out. The capture and performance figures above predate the review fixes.
