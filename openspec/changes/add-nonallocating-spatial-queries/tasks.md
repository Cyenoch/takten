# Tasks

## 1. Define query behavior (D1, REQ-022)

- [ ] 1.1 Extend the public service, committed provider and edit preview with caller buffers and work counters. Document lifetimes, miss clearing and the first-commit rule. Verify preview changes immediately while queued creation, teleport and removal reach gameplay together at commit.
- [ ] 1.2 Compare seeded rays and every supported sweep primitive against complete results. Include initial penetration, non-unit directions, exact ties, compound sensors, highest layer bits, exclusions, slot reuse and restored images. Reuse one buffer through hit, penetration and miss.
- [ ] 1.3 Implement ordered overlap prefixes and explicit overflow. Test zero, two and five slots for five hits, uneven columns, exhausted internal scratch and retry on the same boundary. Verify incomplete authoritative decisions cannot publish.

## 2. Eliminate temporary work (PERF-001)

- [ ] 2.1 Reuse native scratch and callbacks, ending broad-phase borrows before exact tests. Force a late nearest candidate and an earlier filtered obstacle. Verify nearest tie order and measured early exit after the first eligible obstruction.
- [ ] 2.2 Probe the pinned binding's scalar operations, instrument JS and WASM allocation events and count and release wrappers on all exits. Run 10,000 hits and 10,000 misses per operation. Verify both allocation counts and native resources after disposal.
- [ ] 2.3 If temporaries remain, finish the deterministic same-version buffer-writing binding. Require ABI, binary size, cold image replay and repeated zero-allocation evidence before closing this task. Record the qualifying probe even if the current binding suffices.
- [ ] 2.4 Attribute synchronization, motors, solve, capture and queries independently. Batch actual changes and skip redundant sleeping-body writeback. Verify wakes, contacts, commands and a one-byte image shortfall with recovery from the preceding checkpoint (PERF-002).

## 3. Migrate real consumers and qualify

- [ ] 3.1 Move Frostline line of sight, inventory, grenade and eligible operator calls to reusable inputs. Preserve later-hit filtering in weapon logic. Test an eliminated soldier in front of a valid target and replay identical shots and damage.
- [ ] 3.2 Migrate applicable AI, camera, audio and character callers. Exercise obstruction identity, camera clearance, support selection and complete tool inspection. Compare each with the original full results.
- [ ] 3.3 Measure five warmed 900-step runs of 32 units with seed 42. Verify mean physics cost at most 0.70 ms and p95 at most 1.10 ms by median run statistic, with complete equivalent images, events and hashes.
- [ ] 3.4 Exercise Web, WeChat, Douyin and headless builds and restore a checkpoint on each compatible binary. Verify rollback to the previous matched provider and run `bun run check`, `bun run test` and strict OpenSpec validation.
