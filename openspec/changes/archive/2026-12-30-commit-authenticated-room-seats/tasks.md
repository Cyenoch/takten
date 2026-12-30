# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for task 3.3. The notes below preserve the original test results and any measurements still outstanding at closure.

## 1. Reserve and promote authenticated peers

- [x] 1.1 Move managed replication admission into the shared controller and preserve synchronous ticket consumption. Test non-upgrade requests, an invalid fence, duplicate consumption, two identities competing for one place and one identity retrying. Assert bounded distinct reservations and zero pre-Hello players.
- [x] 1.2 Track pending player and spectator ownership through failed upgrade, absent open, disconnect, supersession and five-second timeout. Verify released capacity, fresh-ticket requirements and generation-specific cleanup when an old close arrives after a new reservation.
- [x] 1.3 Coordinate Hello validation and the manager and host transition without yielding. Exercise wrong fingerprint, malformed role, trailing data, ban, kick, owner change and settlement between reservation and Hello. Verify the incumbent can still command its original actor after failed candidates.
- [x] 1.4 Publish explicit control notifications after both mappings commit. Replace one socket twice, inject old input and close callbacks and exercise authorized spectator switching. Check role counts, one first join, exact handoff generations and no stale commands.

## 2. Start with a ready roster

- [x] 2.1 Expose and document the typed start policy, ready controls and ordered roster. Reject a mixed auto-start configuration, wrong content, unauthenticated ready and a stale ready after disconnect. Verify only the authorized owner can start.
- [x] 2.2 Freeze the eligible roster and invalidate all pre-start reservations and tickets atomically. Exercise two ready players on seats 1 and 32 with 30 vacancies, duplicate start, late Hello, unused old tickets and a single-player policy. Verify host seat zero and no synthetic peers.
- [x] 2.3 Integrate Frostline's seat-to-slot binding and placement with the scheduled first command. Verify baseline acknowledgement and a fresh start are required for control, an early action has no effect and only one motor owner writes each actor.

## 3. Retire and restore control

- [x] 3.1 Centralize grace expiry and revocation. Test a successful return immediately before expiry, a Hello exactly at expiry before periodic cleanup, zero grace, a kick with a pending candidate and reuse in an open room. Count one release and verify frozen membership.
- [x] 3.2 Run two real bundled clients through loss, replacement during drain and elimination. Assert neutralization, preserved actor state, game-directed takeover only after expiry, result-only return and terminal rejection after settlement.
- [x] 3.3 Exercise existing rollback, unauthenticated, open replication, spectator and Worker integration tests. Build Web, WeChat and Douyin, verify redacted admission outcomes and run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.

### Verification on December 24, 2026

- `packages/server/src/roomAdmission.test.ts` exercised competing reservations, failed and missing opens, role switches, malformed Hellos, ownership changes, multiple replacements, frozen seats 1 and 32, zero grace and Hello at the 301 ms grace boundary.
- `packages/server/src/server.test.ts` used two independent clients over real bundled WebSockets, recovered and replaced a controller during drain, returned the captured terminal result and rejected entry after settlement. The Worker fixture used the shared promotion path with simulated socket pairs.
- `examples/frostline/src/server/rooms.test.ts` verified the placed second soldier, neutral prefill, one shot on the scheduled tick, one motor writer and takeover after grace. The existing independent-room trace also passed.
- The targeted command `bun test packages/server packages/net examples/frostline/src/server` passed 348 tests across 47 files with 22,404 assertions. Twelve database integration cases were skipped. Task 3.3 remains open for the full suite and Web, WeChat and Douyin builds outside this verification scope.
