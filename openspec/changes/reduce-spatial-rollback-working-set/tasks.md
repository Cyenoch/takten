# Tasks

## 1. Establish the storage baseline (A2, PERF-002, PAIN-004)

- [x] 1.1 Use change 01 to inventory row width, live rows, capacity, fixed bytes and complete solver image. Reconcile the 32-unit capture and agree source layout with change 02 before moving columns.
- [x] 1.2 Convert eligible rare data and its direct-slot consumers to bounded sparse storage. Test removal, recycled slots, iteration order, capacity errors and future allocation. Verify planar and spatial-only configurations register only required state.
- [x] 1.3 Version the changed layout across net, replay, save, server and editor checkpoints. Document regeneration and verify a mismatched import preserves the active World and reports the conflicting version.

## 2. Propagate actual transform changes

- [x] 2.1 Add static intent, topology tracking, local bit comparison and work counters. Compare raw writes, physics writeback, ancestor insertion and removal, parent death and atomic reparenting with full propagation. Verify zero static recompositions at rest.
- [x] 2.2 Update previous locals at the next step and propagate late presentation edits before draw. Exercise movement, sleep, wake, opposite quaternion signs, teleport and restore at 30, 60 and 120 Hz. Compare sampled bases, first restored picture and subsequent hashes.
- [x] 2.3 Migrate static Frostline placements and document authoring intent. Verify an edited tagged parent updates its descendants immediately while unrelated branches incur no matrix work.

## 3. Retain rollback history by tick

- [x] 3.1 Extend `SnapshotRing` with full and paged storage, `copyInto` and statistics. Test unequal tails, short copies, missing ticks, writable full views, detached page reads and exact exported images.
- [x] 3.2 Stage and publish pages atomically. Exercise 10,000 mixed captures, duplicate ticks, random restores, wrap, forks, clear and capture failure. Compare every retained version to a full history and reconcile storage and scratch bytes.
- [x] 3.3 Preserve restore preparation, future visibility and fault recovery. Inject damaged solver data and a failing observer separately. Verify ring position, restore count, immediate queries, pending motion, sensor transitions and recovery in both modes.
- [x] 3.4 Migrate the prediction timeline to measured storage options and document memory accounting. Export a checkpoint for a fresh spectator and verify confirmed sounds, contacts and hashes for 0, 1 and 10-step corrections including real history recapture.

## 4. Verify the rollback workload

- [x] 4.1 Run five warmed 900-step rounds with at least 1,000 checkpoint cycles each. Verify all size, transform, capture, hash, restore and correction limits in “Compare a fixed rollback workload” and report worst runs separately.
- [x] 4.2 Check Web, WeChat, Douyin and headless traces against versioned movement and event evidence. Exercise full-storage fallback and a matched layout revert. Run `bun run check`, `bun run test` and strict OpenSpec validation.

## 5. Remove byte ceilings from local history and raw recordings

- [x] 5.1 Size ring storage by captures, release abandoned images, migrate callers and preserve history measurements and physics sharing tests.
- [x] 5.2 Retain replay checkpoints by step interval, release obsolete checkpoints and allow an attempt to share its source without reserving a byte quota.
- [x] 5.3 Round-trip large logical input histories, preserve format checks and verify Suncrest Web restore and resimulation with the measured workload.
- [x] 5.4 Dispatch raw JSON and tagged reproductions once per host, preserve envelope validation, and verify long recordings through local Web checks, playback and inspection plus the MCP project boundary.
- [x] 5.5 Count executed simulation steps for backward seeks and distant archive restores, and confirm the test detects a missing hot cache.

### Local replay verification, December 26, 2026

The blank project's seed-42 run yielded a 5,000,364-byte binary and 19,742,095-byte JSON recording of 1,000,001 steps. Before the change, local replay rejected that JSON for its size and a 760,000-step prefix (15,004,049 bytes) for its value count. Local inspection rejected the full file before dispatch. After the change, `check --source disk --frozen --target web` passed, `replay-inspect` reported steps 0 through 1,000,001 and `replay` verified both full encodings through hash `6e14f6d7`. The shorter JSON prefix also verified. A separate fixture with 512 changing input frames passed all three local commands. MCP rejected the same project file at its advertised read boundary.

Two local plays after the caller cleared its input buffer and one independent Web play verified all eight steps of a short recording with final hash 387496986. Regression tests cover legacy inline input, incorrect frame widths and the size, depth and key checks for tagged reproductions.

The seek test counted all 10,800 scheduled simulation steps. Four groups of 15 backward seeks each required zero additional steps. Seeking to step 650 replayed 50 steps. Disabling the hot cache in a temporary copy raised the first group's count to 780. Disabling intermediate archive entries raised the distant seek count to 650. Both changes failed the corresponding assertions.

### Web history and recording verification, December 26, 2026

The 64 MiB ceiling came from the Suncrest rollback script. Local prediction used a sentinel of `Number.MAX_SAFE_INTEGER`. Replay checkpoints had a separate 128 MiB default that also controlled editor attempts. The recording codec charged every repeated input as a new array. The test runner evicted changes between steps after 100 edits and periodic states after 20 entries.

With Bun 1.5.0 in production mode, the headless Web target ran one cold and five warmed rounds of the seed-42 workload, followed by a separate Web trace. Each measured round ran 900 steps, 200 presentation frames, 1,000 checkpoint cycles with hashes before and after restore and 40 ten-step corrections on each path. All seven traces agreed on layout 77636496, final hash 866168353, movement `89a1e3f11b1bbad5` and 203 ordered events `4a6bc1ee2b60bbf2`. The 60 retained images covered 261,190,404 logical bytes. Resident storage was 46,321,344 bytes including 4,448,280 bytes of scratch, with 3,710 shared pages and a peak of 49,006,364 bytes.

| Web measurement (ms)                             | Median of five | Worst round |
| ------------------------------------------------ | -------------: | ----------: |
| Mean simulation transforms                       |         0.2319 |      0.4592 |
| Mean presentation transforms                     |         0.0897 |      0.1181 |
| Mean canonical full capture                      |         0.4554 |      0.5420 |
| Mean paged capture                               |         1.0787 |      1.6530 |
| Mean state hash                                  |         1.0644 |      1.2338 |
| P99 paged restore                                |         6.1555 |      9.4103 |
| P95 restore and ten steps                        |       467.9643 |    514.5111 |
| P95 restore and ten steps with history recapture |       483.5226 |    547.2188 |

The expanded scene exceeded the original simulation transform, full capture, hash, restore and correction timing targets. The presentation median met its target.

An independent Web run stored all 60 images in both full and paged histories. Every image matched byte for byte. Full storage retained 261,191,364 bytes and peaked at 265,402,592 bytes. Restoring step 841 once from full history and twice from paged history reproduced all 59 subsequent hashes, movements and 90 event deliveries on each pass.

Separate Web replay checkpoints retained 700,996,060 snapshot bytes through step 900 at an observed five-step interval. Forking shared those entries. Dropping the attempt's suffix after step 890 retained 692,110,384 bytes in the attempt and preserved the original. Replaying the ten steps reproduced the hash above. Releasing each history reduced its referenced snapshot bytes to zero.

The local network benchmark reproduced state `7f9702fe` and 53 ordered events (`33e64eee`) with 53 confirmed sounds for zero, one and ten steps of correction, with and without profiling. The added median frame time was 0.005459 ms.

A separate 17-slot ring with 4 MiB of changing data per tick reached 71,304,936 resident bytes in full mode and 75,708,428 in paged mode. Both restored the oldest retained tick, replayed the suffix exactly and released all but the 272-byte index on clear. A binary recording with 1,000,001 identical frames across 1,025 resources represented 1,025,001,025 logical bytes in 6,087,600 bytes including a header larger than 1 MiB. Every input and hash survived decoding. The tests also cover JSON and binary repeated frames, truncated streams, invalid delta ranges, overflows, source and attempt isolation, rolling windows, session disposal, incompatible layout reload and rewind through 101 edits between steps.

## Suncrest rollback verification

Run `NODE_ENV=production bun examples/suncrest/scripts/rollback.ts` with Bun 1.5.0. The expanded Hydro Basin starts through `configureOffline("solo")` with seed 42, 32 combatants, 900 steps and 60 retained ticks. The previous layout exhausted the 64 MiB ring at a request for 67,475,508 bytes in the initial trace. Only diagnostic runs used a larger ring to measure the previous layout.

After the movement, surface and scene updates on December 26, 2026, a paired run with the same content produced the following figures. The previous layout ended at state hash 4222407976. Physics3D v5 ended at 3295958897 with a 43.18 MiB peak. A cold and a warmed v5 round each completed 1,000 checkpoint cycles and 40 corrections per path. Both layouts reproduced the movement and event digests below.

| History at step 900 (bytes) | Previous layout | Physics3D v5 |
| --------------------------- | --------------: | -----------: |
| Logical                     |     248,948,984 |  248,948,984 |
| Resident, including scratch |      85,373,312 |   43,336,012 |
| Scratch                     |       4,154,484 |    4,154,484 |
| Peak, including staging     |      90,065,608 |   45,281,308 |

### Initial trace and five warmed rounds

The native blob moved on 51 of the last 60 transitions. Across 16,527 whole 4 KiB pages, 15,864 changed at their original positions. Aligning only the start still changed 14,942 pages, and aligning the end changed 5,484. Moving the native blob ahead of variable records alone peaked at 83,862,308 bytes. Reversing the entire blob peaked at 51,107,408 bytes.

Over the last 300 transitions, the first 256 KiB had 9,339 page matches from the start and 1,702 from the end. The rest had 9,823 matches from the start and 56,147 from the end. Keeping the leading quarter in whole 64 KiB blocks gave a stable 256 KiB prefix throughout that interval. Reversing the remaining bytes reduced the peak to 43.20 MiB, within the 48 MiB target.

At tick 890 the original and v5 captures had identical handle tables, 1,131,938 native bytes after decoding, 8,160 bytes of pair and character data and matching game data. The previous layout (3828850452) was rejected before publication. Its state hash at step 900 was 210262721. The new layout is 45073926 and the final hash is 1606228636. Both traces produced the same 115,200 movement values (`33f6ea8713a954db`) and 179 ordered outcome and physics events (`cb92eb1de2485090`).

All 60 retained images matched direct raw captures and restored their exact bytes, contacts, ray hits, movement and state hashes. Three rewinds to step 841 replayed the remaining 59 steps each, reproducing all 231 event deliveries and recaptured hashes. A fresh App using the headless Web target loaded step 841 and matched every state hash, contact set, ray hit and event through step 900.

The largest image was 4,154,484 bytes (3.96 MiB), above the 1.50 MiB target. The final 4,149,124-byte image included 1,558,036 bytes of physics state. One cold round preceded five warmed rounds on macOS arm64. Each included 900 captures, 200 headless presentation frames, 1,000 checkpoint cycles and 40 ten-step corrections per path. The expanded scene exceeded the P0 simulation transform, full capture, hash, restore and correction time limits.

| Measurement (ms)                                 | Median of five | Worst round | P0 limit |
| ------------------------------------------------ | -------------: | ----------: | -------: |
| Mean simulation transforms                       |         0.1677 |      0.2174 |     0.10 |
| Mean presentation transforms                     |         0.0644 |      0.1013 |     0.12 |
| Mean canonical full capture                      |         0.2517 |      0.2658 |     0.24 |
| Mean paged capture                               |         0.7619 |      0.9212 |        — |
| Mean state hash                                  |         0.5626 |      0.5776 |     0.32 |
| P99 paged restore                                |         3.4667 |      3.9499 |     2.00 |
| P95 restore and ten steps                        |       279.7942 |    325.0808 |    16.67 |
| P95 restore and ten steps with history recapture |       301.9738 |    346.6846 |        — |

## Historical Frostline verification

Measured on macOS arm64 with Bun 1.5.0. The seed-42 encounter starts with Enter. At step 2 on the original layout (0a7e0c18), 124,112 fixed bytes, 1,810,192 slot bytes (1,109 of 1,281 slots, 1,412 bytes per row), 61,700 sparse bytes and 517,972 solver bytes gave 2,513,976 bytes. The animation stores and Senses3D were already sparse. Change 02's optional PrefabSource keeps its existing source keys and capacity. Frostline uses the planar sprite and transform plugin dependencies required by Pixi, camera and animation. A transform3D-only App and a presentation-only World exercise independent registration.

Arena v4 at step 2 uses 124,296 fixed bytes, 159,216 slot bytes (124 bytes per row), 427,164 dense component bytes, 58,204 sparse bytes and 517,972 solver bytes. The 32 controllers occupy 960 bytes, 32 motors 7,520 bytes and 31 perception rows 4,164 bytes. The complete image is 1,286,852 bytes. At step 900 the image changed from 2,513,648 to 1,286,524 bytes, including 517,644 solver bytes. The baseline and candidate agree on the 115,200 movement values (digest `f9a25885f2019222`) and 141 ordered shots and physics events (`f4443350db8dafa6`). The new layout is 1379329230 and the final hash is 1213189019. All 1,108 spatial rows were tested with zero recompositions at rest.

The original `examples/frostline/scripts/rollback.ts` ran one cold round followed by five warmed rounds of 900 steps, 200 headless display frames, 1,000 checkpoint cycles and 40 corrections per path. The largest image was 1,328,040 bytes. The last 60 captures represented 77,191,440 logical bytes in 4,945,084 resident bytes including 1,328,040 scratch bytes and 306 shared pages. The peak including staging was 31,562,768 bytes. The largest snapshot was 1.27 MiB against a 1.50 MiB limit and peak storage was 30.10 MiB against 48 MiB.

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
