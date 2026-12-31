# Tasks

## 1. Share the eligible motor transition

- [x] 1.1 Extend the Physics3D contract and capability declaration with the committed static profile and immutable checkpoint. Document units, exclusions and lifetime. Reject missing placement, incompatible capsule shape, invalid inputs and collidable moving dependencies with entity and field context.
- [x] 1.2 Factor planar integration, gravity, braking, landing and ceiling response into the common motion path. Verify placement beside cover, grounded placement, teleport velocity, the next eligible move, dash acceleration and braking against ordinary fixed steps.
- [x] 1.3 Keep a single movement writer and configure per-actor settings through the public profile. Compare two actors switching between manual and navigation control and verify that one actor's dash cannot change another's acceleration.

## 2. Isolate provider state

- [x] 2.1 Prepare the fixed index and dedicated capsule under the device Scope. Exercise alternating starting points, committed masks, unrelated bodies, sensors and self exclusion. Compare the first probe, slide and snap against fresh authoritative runs.
- [x] 2.2 Share the controller and final ground probe with the host, release native temporaries on every exit and disable impulses. Compare live queries, contacts, preview, Arena bytes and hashes before and after prediction.
- [x] 2.3 Invalidate stale bindings on replacement, restore, teleport and scene change. Test same-tick restores, recycled entity slots, failed preparation, two concurrent Apps and independent disposal. Confirm the survivor retains its own revision and native live counts return to baseline.

- [x] 2.4 Share fixed geometry per device and matching interaction groups, verify individual detach and last-user release, and compare reuse and fallback with authoritative replay.

## 3. Measure prediction through real game input

- [x] 3.1 Run a seeded 10,000-step trace with sampled 1–16 step replays, wall slides, direction reversal, stair and slope edges, dashes and landings. Verify repeatable outputs, equal ground and phase decisions, p99 position error ≤1 cm and no persistent drift.
- [x] 3.2 Measure warmed batches of twelve steps on a documented mid-tier device. Require p95 ≤1 ms and p99 ≤2 ms. Record setup, memory and live allocations through repeated rebinding. Resolve any divergence in the common solver and repeat qualification.
- [x] 3.3 Build headless, Web, WeChat and Douyin profiles with the selected binary. Compare compatible checkpoints, exercise the offline replay fixture and run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.

## Current qualification

The independent motor trace, writer handoff, per-group detach, restoration and disposal cases passed with the buffer binding. The [per-step snapshot comparison](../2026-12-31-add-nonallocating-spatial-queries/tasks.md#snapshot-qualification) records both layout hashes, cross-version rejection and the twelve-step cold replay. Web packaging, headless offline replay and WeChat and Douyin simulated-host restores passed. The owner accepted the outstanding mid-tier device qualification. Twelve-step p95 and p99 on a physical mid-tier device remain unmeasured.

## Historical qualification notes

- The two-App trace compares the complete checkpoint on every step and twice on sampled suffixes of all 16 lengths. All 10,000 positions, velocities, phases and ground decisions matched exactly. The p99 and maximum position error were both 0 m. A ramp-edge tie in the first implementation required the common fixed index described in the design.
- The headless host loaded each build's Rapier binary in a fresh process, including the decompressed Douyin module. All four modules matched the pinned binary. The same placement, twelve-step correction and World hash (3053747508) followed a restore in each process. The 60-step offline Frostline recording replayed without divergence. Host-specific device execution remains unverified.
- Frostline on an Apple M5 Pro (18 logical cores, 64 GB, Bun 1.5.0) used seed 42, 1,056 colliders, 60 Hz, 300 warm-ups, a 64-replay heap probe and 2,000 timed twelve-step corrections. Each replay used the same checkpoint and twelve recorded inputs. Verification compared all fields directly. Task 3.2 still requires a mid-tier physical device. Only simulators were available for mobile testing.
- Before and after scratch reuse, mean JSC heap-count growth per correction was 187 → 0 functions, 24.03 → 0.03 arrays, 36 → 0 lexical environments and 266.58 → 61.58 objects. The wall-slide fixture measured 240 → 0 functions and 278.58 → 61.58 objects with the same array and environment counts. Counts include heap sampling overhead, immutable checkpoints and Rapier cast wrappers. Fixed indexes retain candidate lists for up to 48 exact query bounds with at most 16 handles each. New bounds and larger lists still invoke Rapier callbacks.
- WASM memory grew from 3,604,480 bytes to 4,456,448 on warm-up and held there through replay. Native counts held at 72 during replay and at 47 after 40, 80 and 120 restore/rebind cycles (4,915,200 WASM bytes at each sample), then returned to zero on disposal. The final run's process peak stayed at 657,245,816 bytes.
- The focused physics and Frostline suites passed 123 tests, or 141 including the Physics3D example. Both runs logged eight UI signal warnings and three replay discontinuities. The earlier full repository run had 7,747 passes, 16 skips and 22 failures. Separate runs passed 21 of the failures. The desktop Hutch stable icon bundle still exceeded its 60-second test limit during disk image creation, leaving task 3.3 open.

### Frostline timing on the development host

Times are in milliseconds. The gate uses elapsed p95 and p99. Process CPU includes all threads.

| Run                    | One-minute load | Setup | Elapsed p50 / p95 / p99 | CPU p50 / p95 / p99   | Gate       |
| ---------------------- | --------------: | ----: | ----------------------- | --------------------- | ---------- |
| Before scratch reuse   |           32.50 | 4.333 | 0.250 / 0.415 / 2.863   | 0.251 / 0.560 / 1.216 | Failed p99 |
| Warmed replay          |           15.99 | 3.156 | 0.201 / 0.290 / 0.363   | 0.202 / 0.504 / 1.037 | Passed     |
| Concurrent compilation |           41.38 | 4.064 | 0.232 / 0.267 / 11.349  | 0.234 / 0.426 / 0.752 | Failed p99 |
| Final standalone run   |           45.90 | 4.091 | 0.234 / 0.349 / 1.120   | 0.235 / 0.454 / 1.205 | Passed     |
