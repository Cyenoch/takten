# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for tasks 3.3, 3.4. The notes below preserve the original test results and any measurements still outstanding at closure.

## 1. P0 — Bound socket setup and traffic

- [x] 1.1 Expose the negotiated protocol across the platform socket lifetime. Reuse the split adapter for bundled rooms and verify one Hello for immediate, deferred and already-open sockets. Reject missing or wrong negotiation, text and gameplay before open. Verify redacted failures and one close on asynchronous error.
- [x] 1.2 Require real upgrade and approved production origins, offer the ticket and `takten.v1` and select only the room protocol. Exercise actual bundled WS upgrade, failed reservations, query-ticket rejection, exact byte windows and scope cancellation through the public entry.
- [x] 1.3 Migrate the transport, split structure, Worker, relay, memory, testing and simulated-link adapters. Type-check structural assignment and verify positive, queued, dropped, exceptional and closed sends, unknown counters and Worker limit rejection. Document the changed contract.
- [x] 1.4 Commit delivery and component bookkeeping only for accepted writes. Test drain, synchronous reentrancy, rejected introductions and removals, reliable failure and a late platform error. Verify no duplicate submission, false ACK or resurrected entity.
- [x] 1.5 Enforce per-peer message, burst, byte and age limits. Exercise each limit at and just beyond capacity, including 64 frames, 64 KiB, 128 outcomes and 16 KiB. Verify overflow forces recovery before partial publication. Leave during open and verify all owned resources close. In a two-player room reconnect once with a fresh ticket and verify the original seat receives the complete starting view before control.

## 2. P1 — Recover the original world

- [x] 2.1 Unify single-flight retry, fresh ticketing, cancellation and the remaining grace deadline. Use TestClock to check the immediate, 250, 500, 1,000 and 2,000 ms attempts, bounded jitter, late HTTP completion, terminal denial and cancellation at every stage.
- [x] 2.2 Route lost sessions through reconnect and live replacement through transport switch. Test a failed candidate, two successful replacements, stale epochs, same-epoch wrong incarnation, wrong role or seat, stale callbacks, region change and leave. Assert one promoted peer and correct fence lifetime.
- [x] 2.3 Await full baseline activation before enabling control. Exercise single and eight-fragment views, a ninth fragment, over 32 KiB, mixed ticks, missing tail, one-second timeout and interruption. Verify atomic replacement, removal of absent actors and one ordered release of newer events.
- [x] 2.4 Restore Frostline through the normal room client. Verify the original actor, inventory, active objects and results together. Check neutral prefill, new sequence start, result-only elimination, suppression of old held actions and one terminal outcome after grace. Document playable readiness.

## 3. P2 — Qualify stalls and host changes

- [x] 3.1 Run a real slow reader beside a healthy peer. Cross 4, 16 and 2 KiB thresholds and the 50 ms, 150 ms and one-second limits. Verify coalescing, priority, baseline recovery, bounded memory, slow-peer isolation and the independent RPC path.
- [x] 3.2 Apply symmetric and asymmetric ordered stalls, 1% and 5% loss profiles and repeated one-to-ten-second cuts. Verify the 250 ms blocked signal, 100 ms extrapolation ceiling, 1.5-second recovery trigger, no replay burst and p95 ticket-to-play ≤2 s after service returns within grace.
- [x] 3.3 Verify real binary WSS, selected protocol, allowed origins, host network switch, foreground resume and unknown backlog on Web, WeChat and Douyin. Record target versions and separate observed stalls from injected loss. Check zero remaining retry workers, sockets or listeners after shutdown.
- [x] 3.4 Run the bundled, split, Worker, relay and memory integration suites and inspect the portable client graph. Exercise a drain and matched-client rollback. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.

## Local qualification

- The bundled test pauses an upgraded TCP reader, checks the healthy socket and RPC Pong on the same listener, then resumes the reader and observes drain. Deterministic peer tests exercise the individual byte and age thresholds.
- The managed two-player test measures ticket issuance through control activation on an ordered in-memory link across 20 reconnects, with 1–10 second cuts at each of 1% and 5% injected loss. The p95 assertion uses a 2,000 ms ceiling. The local bundled duel separately exercises real HTTP, WebSocket and result retrieval across restart.
- 3.3 remains open for browser and device WSS qualification, target versions, host lifecycle and resource observations.
- 3.4 remains open for the milestone suite, standalone relay and external integration environments. The targeted run skipped 13 environment-dependent native, PostgreSQL and Redis tests.
