# Tasks

## 1. Establish the storage baseline (A2, PERF-002, PAIN-004)

- [x] 1.1 Use change 01 to inventory row width, live rows, capacity, fixed bytes and complete solver image. Reconcile the 32-unit capture and agree source layout with change 02 before moving columns.
- [x] 1.2 Convert eligible rare data and its direct-slot consumers to bounded sparse storage. Test removal, recycled slots, iteration order, capacity errors and future allocation. Verify planar and spatial-only configurations register only required state.
- [x] 1.3 Version the changed layout across net, replay, save, server and editor checkpoints. Document regeneration and verify a mismatched import preserves the active World and reports the conflicting version.

## 2. Propagate actual transform changes

- [x] 2.1 Add static intent, topology tracking, local bit comparison and work counters. Compare raw writes, physics writeback, ancestor insertion and removal, parent death and atomic reparenting with full propagation. Verify zero static recompositions at rest.
- [x] 2.2 Update previous locals at the next step and propagate late presentation edits before draw. Exercise movement, sleep, wake, opposite quaternion signs, teleport and restore at 30, 60 and 120 Hz. Compare sampled bases, first restored picture and subsequent hashes.
- [x] 2.3 Migrate static Frostline placements and document authoring intent. Verify an edited tagged parent updates its descendants immediately while unrelated branches incur no matrix work.

## 3. Bound rollback history

- [x] 3.1 Extend `SnapshotRing` with full and paged storage, `copyInto` and statistics. Test unequal tails, short copies, missing ticks, writable full views, detached page reads and exact exported images.
- [x] 3.2 Preflight and publish staged pages atomically. Exercise 10,000 mixed captures, duplicate ticks, random restores, wrap, forks, clear and a one-byte deficit. Compare every retained version to a full history and reconcile pooled and scratch bytes.
- [x] 3.3 Preserve restore preparation, future visibility and fault recovery. Inject damaged solver data and a failing observer separately. Verify ring position, restore count, immediate queries, pending motion, sensor transitions and recovery in both modes.
- [x] 3.4 Migrate the prediction timeline to measured storage options and document memory accounting. Export a checkpoint for a fresh spectator and verify confirmed sounds, contacts and hashes for 0, 1 and 10-step corrections including real history recapture.

## 4. Verify the rollback workload

- [x] 4.1 Run five warmed 900-step rounds with at least 1,000 checkpoint cycles each. Verify all size, transform, capture, hash, restore and correction limits in “Compare a fixed rollback workload” and report worst runs separately.
- [x] 4.2 Check Web, WeChat, Douyin and headless traces against versioned movement and event evidence. Exercise full-storage fallback and a matched layout revert. Run `bun run check`, `bun run test` and strict OpenSpec validation.

## Verification evidence

Measured on macOS arm64 with Bun 1.5.0. The seed-42 encounter starts with Enter. At step 2 on the original layout (0a7e0c18), 124,112 fixed bytes, 1,810,192 slot bytes (1,109 of 1,281 slots, 1,412 bytes per row), 61,700 sparse bytes and 517,972 solver bytes gave 2,513,976 bytes. The animation stores and Senses3D were already sparse. Change 02's optional PrefabSource keeps its existing source keys and capacity. Frostline uses the planar sprite and transform plugin dependencies required by Pixi, camera and animation. A transform3D-only App and a presentation-only World exercise independent registration.

Arena v4 at step 2 uses 124,296 fixed bytes, 159,216 slot bytes (124 bytes per row), 427,164 dense component bytes, 58,204 sparse bytes and 517,972 solver bytes. The 32 controllers occupy 960 bytes, 32 motors 7,520 bytes and 31 perception rows 4,164 bytes. The complete image is 1,286,852 bytes. At step 900 the image changed from 2,513,648 to 1,286,524 bytes, including 517,644 solver bytes. The baseline and candidate agree on the 115,200 movement values (digest `f9a25885f2019222`) and 141 ordered shots and physics events (`f4443350db8dafa6`). The new layout is 1379329230 and the final hash is 1213189019. All 1,108 spatial rows were tested with zero recompositions at rest.

Run `NODE_ENV=production bun examples/frostline/scripts/rollback.ts`. One cold round precedes five warmed rounds of 900 steps, 200 headless display frames, 1,000 checkpoint cycles and 40 corrections per path. The largest image was 1,328,040 bytes. The last 60 captures represented 77,191,440 logical bytes in 4,945,084 resident bytes including 1,328,040 scratch bytes and 306 shared pages. The peak including staging was 31,562,768 bytes. The largest snapshot was 1.27 MiB against a 1.50 MiB limit and peak storage was 30.10 MiB against 48 MiB.

During concurrent test suites an exploratory run recorded a 37.601 ms median p95 for restore and ten steps. One-minute load reached 68.7 while waiting for the other suites. The table uses the complete five warmed rounds after that contention subsided, with one-minute load falling from 31.85 to 20.11. A separate network test was still active.

| Measurement (ms)                                 | Median of five | Worst round | P0 limit |
| ------------------------------------------------ | -------------: | ----------: | -------: |
| Mean simulation transforms                       |         0.0474 |      0.0548 |     0.10 |
| Mean presentation transforms                     |         0.0220 |      0.0278 |     0.12 |
| Mean canonical full capture                      |         0.0871 |      0.0925 |     0.24 |
| Mean paged capture                               |         0.2306 |      0.2402 |        — |
| Mean state hash                                  |         0.1774 |      0.1832 |     0.32 |
| P99 paged restore                                |         1.1946 |      1.3880 |     2.00 |
| P95 restore and ten steps                        |        11.2820 |     15.8698 |    16.67 |
| P95 restore and ten steps with history recapture |        15.1923 |     20.9458 |        — |
| Mean propagation, first replay step              |         0.1384 |      0.1723 |        — |
| Mean propagation, replay steps 2–10              |         0.0234 |      0.0319 |        — |
| Mean physics, first replay step                  |         2.0566 |      2.2001 |        — |
| Mean physics, replay steps 2–10                  |         0.5834 |      0.7037 |        — |

Across all 200 warmed history repairs, the first replay step recomposed zero of 1,108 transforms. The first-step and steady-state samples came from the recapture path. The pure correction timer covers direct restore and ten steps. A separate 1,500-step seed-42 hierarchy probe included 185 restores, reparenting and raw edits. All 48,000 world matrices matched full composition element by element.

With 2, 3, 4 and 11 slots over the first 60 moving steps, full storage peaked at 2,630,644 / 5,204,144 / 6,490,944 / 15,498,372 bytes. Pages peaked at 4,453,072 / 4,453,088 / 4,607,104 / 7,842,204 bytes. Three full slots cost 0.054 ms median per capture versus 0.347 ms paged. The default favors capture speed through three slots.

Run `NODE_ENV=production bun packages/features/debug/bench/spatial.bench.ts` for the separate 32-sprite prediction workload. At depths 0, 1 and 10, unprofiled correction p95 was 0.025 / 0.057 / 0.161 ms and the complete headless correction frame took 0.206 / 0.206 / 0.273 ms p95. All depths matched the fresh spectator and uninterrupted run with hash `2cd10605`, 53 bounces and event digest `33e64eee`. Each run verified the ordered final events and 53 sound starts with the silent audio backend. The ten-step path recaptured a still-predicted step.

The network tests repeated each depth with full and paged storage using Box2D, input, tiles and audio. Each run produced one impact at step 16, one playback and a fresh spectator with the same hash. The ten-step repair retained ten captures. Two peers with different local storage modes agreed across at least 500 settled steps. Tests also covered the default two-to-three-step storage cutoff, the per-session memory report and capture rejection with a 512-byte budget.

A separate seed-42 ECS probe exercised 32 sparse units, spatial pose columns, 900 steps and a ten-step paged rewind on Bun, Chromium, the WeChat developer simulator and the Douyin developer simulator. All four returned layout 720808021, state 996441802, 94 events, event digest 3321793742 and movement digest 1567662454. The complete encounter ran headlessly with Web, WeChat and Douyin target configurations. Physical mobile devices were outside this run. The 128-step transform probe agreed on all samples and 2,584 restored bytes across Bun JIT, Bun AOT and headless Chromium, ending at hash 1361507844.

For the release revert check, two ECS builds (v3 from 0a7e0c18 and v4) each rejected the other build's image before publication. Restoring the matching checkpoint and replaying 30 steps produced position 102 and next entity 65538 in both. The respective layouts were 993626931 / 3524200518 and hashes were 4206574316 / 1531991661.

`bun run test --timeout=30000` passed before review fixes (7,876 passed, 16 skipped, zero failures across workspace, editor and Effect). After the fixes, `bun run check`, 255 requested tests, 558 additional Rapier, physics, net, save and replay tests, and all 55 strict OpenSpec validations passed. The new cases cover rejected capture statistics, incompatible save diagnostics, pending collider changes after restore, unpublished transform edits and an isolated snap flag.
