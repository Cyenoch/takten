# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for task 4.2. The notes below preserve the original test results and any measurements still outstanding at closure.

## 1. Negotiate and validate the binary protocol

- [x] 1.1 Use the frozen declaration through `replicationPlugin`, `hostWorld` and `joinWorld`. Exercise correct and incorrect version 5 handshakes, stale connections, unauthorized directions, spectator input and attempted client state submission. Verify the host retains ownership.
- [x] 1.2 Implement the shared 28-byte prefix and 37-byte controls in the replication message table. Check exact bytes for all six operations, waiting-room traffic, direction and generation errors, timestamp wrap and independent delivery histories.
- [x] 1.3 Stage complete reads before applying Delivery, replica and event changes. Corrupt the last field of multi-record frames, add trailing data and send impossible acknowledgments. Verify the previous view, timing, queues and component versions survive intact.
- [x] 1.4 Publish independent byte fixtures and packet documentation. Encode and decode the 55-byte input and 189-byte reply in both test directions. Verify the typed 89, 106 and 140-byte batches, signed coordinates, reserved bits and invalid range failures.

## 2. Commit inputs on the authoritative timeline

- [x] 2.1 Connect ready, initial baseline, baselineApplied and start to committed seat state. Exercise late joins, inactive seats, matched reconnects and a delayed previous-generation message. Verify the first scheduled sequence and no premature input.
- [x] 2.2 Implement bounded sequence slots, canonical overlap and immediate action flushing. Exercise 64 retained entries, the eighth and ninth future positions, a duplicate with changed bytes, suppression and gaps. Verify no duplicate actions or 15 ms collection delay.
- [x] 2.3 Apply inputs in stable seat order before gameplay. Drop three commands while firing and hold depth at six for three steps. Verify substitute bits, continuous depth, movement expiry, cleared triggers and explicit invalidation through a new start.
- [x] 2.4 Publish only successful step results. Freeze a multi-step frame and fault a late hook. Verify no later consumption or leaked output. Record the resolved commands, control changes and chosen history samples and compare authoritative replay at two display rates, including incomplete evidence.

## 3. Deliver bounded views and outcomes

- [x] 3.1 Encode private state and projected records through Replicas. Verify equal-ACK damage, elimination, visibility exit and re-entry, repeated jumps, old ACKs, per-recipient privacy and 1,232/2,048-byte scheduling with a declined send.
- [x] 3.2 Stage and atomically install frozen baselines. Test a single part, eight full parts, a ninth part, mismatched ticks, duplicate IDs, missing tail, one-second timeout, changed actors and interleaved events. Verify complete replacement and follow-up changes.
- [x] 3.3 Sequence reliable events after filtering and send before related state. Exercise one shot with multiple impacts, a redacted cue, rejection, delayed release and a terminal result across recovery. Verify contiguous per-peer numbers and one disposition per action.
- [x] 3.4 Enforce the message, reliable queue and inbound caps. Test immediately below and above each bound and observe explicit recovery, retained results, zero skipped removals and release of pending buffers on close.

## 4. Verify the combined path

- [x] 4.1 Run two authenticated players through actual room startup, movement, action, resumption and settlement. Check ordinary owner transfer, claims, spectator, split switching, lockstep and rollback regressions and measure application bytes for the first profile.
- [x] 4.2 Build the server and all three game targets, exercise binary WSS on Web and both mini-game hosts and record unverified device coverage explicitly. Rehearse a matched revert and run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.

## Verification evidence

- `packages/server/src/predictedRoom.test.ts` drives the room manager with two single-use tickets, two client Apps, resumption and a drain snapshot. The test binds through the returned room handle. The separate scoped-room and committed-roster proposals own pre-publication binding and roster changes.
- The targeted Net, build, CLI and Frostline suite passed 991 tests across 96 files and skipped native packaging without the host library. All 31 server and split integration tests passed. The full suite passed 7,805 tests and skipped 16.
- The built room and two source clients exchanged commands over the in-memory transport. The first player received 30 successes and one rejection. The second received none of those results. A separate profile exercise delivered two impacts, one anonymous cue to the other player and a delayed terminal rejection under the original action key after recovery.
- A second layout produced two consecutive 2,048-byte snapshots, deferred the second entry, rejected the 2,049-byte layout, and replaced the controlled actor under generation two. Protocol 4 and spectator Hello frames were refused. The fixed profile fixtures cover exact application bytes.
- The four release IDs and the matched revert are recorded in `declare-predicted-worlds/tasks.md`. Local protocol harnesses used the shared profile, platform layers and the built server. Chrome and Douyin DevTools (microgame window 3) exchanged binary WSS frames using a pinned local certificate in Chrome and local debugging settings in Douyin. Both sent a 55-byte batch and received ACK one, event one and a private stock count of 29.
- WeChat DevTools rejected the guest app ID. With the Mini Game test account the WSS connection closed with code 1006 before the server saw Hello. The same harness over loopback WS sent a 55-byte batch and received the same ACK, event and checkpoint. Task 4.2 remains open for WeChat WSS with a trusted endpoint. Physical devices and production domains remain unverified.
