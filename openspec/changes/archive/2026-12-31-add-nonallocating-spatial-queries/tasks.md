# Tasks

## 1. Define query behavior (D1, REQ-022)

- [x] 1.1 Extend the public service, committed provider and edit preview with caller buffers and work counters. Document lifetimes, miss clearing and the first-commit rule. Verify preview changes immediately while queued creation, teleport and removal reach gameplay together at commit.
- [x] 1.2 Compare seeded rays and every supported sweep primitive against complete results. Include initial penetration, non-unit directions, exact ties, compound sensors, highest layer bits, exclusions, slot reuse and restored images. Reuse one buffer through hit, penetration and miss.
- [x] 1.3 Implement ordered overlap prefixes and explicit overflow. Test zero, two and five slots for five hits, uneven columns, exhausted internal scratch and retry on the same boundary. Verify incomplete authoritative decisions cannot publish.

## 2. Eliminate temporary work (PERF-001)

- [x] 2.1 Reuse native scratch and callbacks, ending broad-phase borrows before exact tests. Force a late nearest candidate and an earlier filtered obstacle. Verify nearest tie order and measured early exit after the first eligible obstruction.
- [x] 2.2 Probe the pinned binding's scalar operations, instrument JS and WASM allocation events and count and release wrappers on all exits. Run 10,000 hits and 10,000 misses per operation. Verify both allocation counts and native resources after disposal.
- [x] 2.3 If temporaries remain, finish the deterministic same-version buffer-writing binding. Require ABI, binary size, cold image replay and repeated zero-allocation evidence before closing this task. Record the qualifying probe even if the current binding suffices.
- [x] 2.4 Attribute synchronization, motors, solve, capture and queries independently. Batch actual changes and skip redundant sleeping-body writeback. Verify wakes, contacts, commands and a one-byte image shortfall with recovery from the preceding checkpoint (PERF-002).

## 3. Migrate real consumers and qualify

- [x] 3.1 Exercise reusable sight, obstruction and shape casts in the seeded Physics3D fixture. Compare with full results when a foreground sensor or excluded owner precedes an eligible target. Repeat after restore and check identities and distances.
- [x] 3.2 Migrate applicable AI, camera, audio and character callers. Exercise obstruction identity, camera clearance, support selection and complete tool inspection. Compare each with the original full results.
- [x] 3.3 Measure five warmed 900-step runs of 32 units with seed 42. Verify mean physics cost at most 0.70 ms and p95 at most 1.10 ms by median run statistic, with complete equivalent images, events and hashes.
- [x] 3.4 Exercise Web, WeChat, Douyin and headless builds and restore a checkpoint on each compatible binary. Verify rollback to the previous matched provider and run `bun run check`, `bun run test` and strict OpenSpec validation.

## Snapshot qualification

The owner accepted final qualification with simulated mini-game hosts. Device measurements below identify the hardware used.

A 60 Hz headless fixture placed a capsule (radius 0.44 m, half-height 0.38 m, skin 0.016 m, snap 0.12 m) at y = 0.836 m against a floor and a wall at x = 0.5 m. After restoring placement, each process cast a ray to the wall, predicted and applied twelve commands (x = 14, z = 3, acceleration = 0) under gravity −18 m/s², and compared prediction with the committed checkpoint at every step. Each layout ran in two fresh processes. Step 0 is placement.

| Step | World bytes | Physics image bytes | Original state hash | Buffer binding state hash |
| ---: | ----------: | ------------------: | ------------------: | ------------------------: |
|    0 |       24792 |                5712 |           589187803 |                1121558422 |
|    1 |       24812 |                5732 |          3244946923 |                 913800529 |
|    2 |       25648 |                6568 |          1138775152 |                 685460702 |
|    3 |       25660 |                6580 |            55859283 |                1306313711 |
|    4 |       25636 |                6556 |           695944474 |                1733993954 |
|    5 |       25636 |                6556 |           174539161 |                3000628667 |
|    6 |       25636 |                6556 |          3394013888 |                 512575653 |
|    7 |       25636 |                6556 |          2492990971 |                2934516394 |
|    8 |       25648 |                6568 |          3824538816 |                2440284627 |
|    9 |       25648 |                6568 |          4020025391 |                 160838384 |
|   10 |       25636 |                6556 |          2091414103 |                2006720045 |
|   11 |       25648 |                6568 |           466266524 |                3635432753 |
|   12 |       25636 |                6556 |           893882257 |                2946752358 |

Within each layout, all 13 snapshots had zero differing bytes between runs. Across layouts, every pair differed at exactly offsets 32–35 inclusive. These bytes store the little-endian Arena v4 layout hash (1538320090 for the published module, 2129862462 for the buffer binding). The physics image and all remaining bytes matched on each step. The resource name includes the module SHA-256, so `world.stateHash()` includes different header bytes. Both directions of cross-loading produced `[ecs:SNAPSHOT_MISMATCH]` before changing the live snapshot. Restoring the original provider and binary together replayed the original save through hash 893882257.

## Binding and workload qualification

- The published 0.21.0 module returned −1 for a short ray, 1 at the endpoint, 0 inside a solid and 1 for the exit. Its wrapped surface calls produced 20,000 temporary results in 20,000 casts. The positive control in `nonallocQueries.test.ts` checks both the original wrapper constructor and the Rust allocator before exercising the public API.
- The matched binding builds from Rapier commit `b716d375efc0201003f0cd9ef7168eee0b62c177` and the locked 0.36.0 crate with the same solver sources. Rust 1.98.1, wasm-bindgen 0.2.121, Binaryen 134.a and Bun 1.5.0 on macOS arm64 reproduced the WASM, JS and declarations byte for byte in independent build directories. The module grew from 3,105,893 to 3,129,978 bytes (Brotli 849,620 to 854,367). The matched glue resolves 31 imports and 907 exports. Both modules report the same Binaryen features.
- The 186 focused physics tests passed. Each reusable operation ran 10,000 hits and 10,000 misses. Another 10,000 pairs exercised cylinder ray normals and box surface casts. Explicit JS query allocations, generated result wrappers and Rust allocator calls all stayed at zero. JSC live-type sampling separately guards against per-call arrays, functions and lexical environments. Native resources returned to baseline after disposal. Startup interruption and both step and restore trap probes passed.
- The Web release emitted the verified module and the headless offline recording replayed. WeChat and Douyin simulated hosts loaded the subpackage, restored a contact checkpoint, checked the World hash and queried the restored scene. Physical mobile hosts remain untested. The release pack and its extracted backend ran with Rust absent from PATH. A fresh consumer replayed all 13 frames. The npm dry run passed.
- Run `NODE_ENV=production bun packages/backends/physics3d-rapier/bench/spatial.ts` alone. On an M5 Pro, the preliminary run measured 0.520 ms mean and 0.649 ms p95 by median of five 900-step runs. Under concurrent workspace load the final binary measured 1.865/4.007 ms and 4.124/8.658 ms. The final packaged binding in an isolated checkout on the same M5 Pro recorded 0.488 ms mean and 0.565 ms p95 by median of five runs. The means ranged from 0.464 to 0.530 ms and p95 from 0.521 to 0.642 ms. Each final run matched the unprofiled reference poses, 1,697 ordered transitions, 825,916-byte physics image and World hash 1847299472, including a ten-step rewind. Each recorded 28,800 reused sweeps, 71,295 candidates and 32,209 exact tests with zero query allocations, wrappers or overflows.
