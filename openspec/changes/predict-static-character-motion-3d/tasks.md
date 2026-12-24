# Tasks

## 1. Share the eligible motor transition

- [ ] 1.1 Extend the Physics3D contract and capability declaration with the committed static profile and immutable checkpoint. Document units, exclusions and lifetime. Reject missing placement, incompatible capsule shape, invalid inputs and collidable moving dependencies with entity and field context.
- [ ] 1.2 Factor planar integration, gravity, braking, landing and ceiling response into the common motion path. Verify placement beside cover, grounded placement, teleport velocity, the next eligible move, dash acceleration and braking against ordinary fixed steps.
- [ ] 1.3 Keep a single movement writer and migrate Frostline's per-actor settings through the public profile. Compare two actors switching between manual and navigation control and verify that one actor's dash cannot change another's acceleration.

## 2. Isolate provider state

- [ ] 2.1 Prepare the fixed index and dedicated capsule under the device Scope. Exercise alternating starting points, committed masks, unrelated bodies, sensors and self exclusion. Compare the first probe, slide and snap against fresh authoritative runs.
- [ ] 2.2 Share the controller and final ground probe with the host, release native temporaries on every exit and disable impulses. Compare live queries, contacts, preview, Arena bytes and hashes before and after prediction.
- [ ] 2.3 Invalidate stale bindings on replacement, restore, teleport and scene change. Test same-tick restores, recycled entity slots, failed preparation, two concurrent Apps and independent disposal. Confirm the survivor retains its own revision and native live counts return to baseline.

## 3. Measure prediction through real game input

- [ ] 3.1 Run a seeded 10,000-step trace with sampled 1–16 step replays, wall slides, direction reversal, stair and slope edges, dashes and landings. Verify repeatable outputs, equal ground and phase decisions, p99 position error ≤1 cm and no persistent drift.
- [ ] 3.2 Measure warmed batches of twelve steps on a documented mid-tier device. Require p95 ≤1 ms and p99 ≤2 ms. Record setup, memory and live allocations through repeated rebinding. Resolve any divergence in the common solver and repeat qualification.
- [ ] 3.3 Build headless, Web, WeChat and Douyin profiles with the selected binary. Compare compatible checkpoints, exercise the offline replay fixture and run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.
