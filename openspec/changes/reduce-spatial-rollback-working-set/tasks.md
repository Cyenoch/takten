# Tasks

## 1. Establish the storage baseline (A2, PERF-002, PAIN-004)

- [ ] 1.1 Use change 01 to inventory row width, live rows, capacity, fixed bytes and complete solver image. Reconcile the 32-unit capture and agree source layout with change 02 before moving columns.
- [ ] 1.2 Convert eligible rare data and its direct-slot consumers to bounded sparse storage. Test removal, recycled slots, iteration order, capacity errors and future allocation. Verify planar and spatial-only configurations register only required state.
- [ ] 1.3 Version the changed layout across net, replay, save, server and editor checkpoints. Document regeneration and verify a mismatched import preserves the active World and reports the conflicting version.

## 2. Propagate actual transform changes

- [ ] 2.1 Add static intent, topology tracking, local bit comparison and work counters. Compare raw writes, physics writeback, ancestor insertion and removal, parent death and atomic reparenting with full propagation. Verify zero static recompositions at rest.
- [ ] 2.2 Update previous locals at the next step and propagate late presentation edits before draw. Exercise movement, sleep, wake, opposite quaternion signs, teleport and restore at 30, 60 and 120 Hz. Compare sampled bases, first restored picture and subsequent hashes.
- [ ] 2.3 Migrate static Frostline placements and document authoring intent. Verify an edited tagged parent updates its descendants immediately while unrelated branches incur no matrix work.

## 3. Bound rollback history

- [ ] 3.1 Extend `SnapshotRing` with full and paged storage, `copyInto` and statistics. Test unequal tails, short copies, missing ticks, writable full views, detached page reads and exact exported images.
- [ ] 3.2 Preflight and publish staged pages atomically. Exercise 10,000 mixed captures, duplicate ticks, random restores, wrap, forks, clear and a one-byte deficit. Compare every retained version to a full history and reconcile pooled and scratch bytes.
- [ ] 3.3 Preserve restore preparation, future visibility and fault recovery. Inject damaged solver data and a failing observer separately. Verify ring position, restore count, immediate queries, pending motion, sensor transitions and recovery in both modes.
- [ ] 3.4 Migrate the prediction timeline to measured storage options and document memory accounting. Export a checkpoint for a fresh spectator and verify confirmed sounds, contacts and hashes for 0, 1 and 10-step corrections including real history recapture.

## 4. Verify the rollback workload

- [ ] 4.1 Run five warmed 900-step rounds with at least 1,000 checkpoint cycles each. Verify all size, transform, capture, hash, restore and correction limits in “Compare a fixed rollback workload” and report worst runs separately.
- [ ] 4.2 Check Web, WeChat, Douyin and headless traces against versioned movement and event evidence. Exercise full-storage fallback and a matched layout revert. Run `bun run check`, `bun run test` and strict OpenSpec validation.
