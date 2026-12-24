# Tasks

## 1. Drive absolute room deadlines

- [x] 1.1 Implement the manager's monotonic epoch, phase transitions and exact integer deadline calculation. Use Effect TestClock to exercise early, exact, late and fractional-millisecond wakes at 30 and 60 Hz. Verify consecutive committed ticks and zero waiting debt.
- [x] 1.2 Install a single managed replication stepper and consume quotas through the existing manual frame. Compare 0, 1, 3 and 2 steps under different frame durations with an identical input trace. Assert actual per-frame counts, fixed dt, one frame callback and equal projections.
- [x] 1.3 Bound catch-up to three steps per turn. Inject seven overdue steps, a terminal signal during the first step and a fault during the second in separate runs. Verify yields, successful prefixes, no tentative snapshot and one settlement. Document step ownership and limits.

## 2. Service idle links and publish results

- [x] 2.1 Pass a continuous network clock and service waiting frames. Connect two peers, answer idle probes on one and withhold Hello on the other. After ten seconds verify five-second expiry, zero gameplay ticks and a single on-time first step after start.
- [x] 2.2 Schedule snapshots by crossed committed ticks. Capture all seven history and result records across the catch-up case and verify one latest state per eligible turn, original cadence and ordered results even when a snapshot is deferred.
- [x] 2.3 Continue the epoch across running-to-draining transitions. Test deadline, idle and grace processing during waits and cancellation. Confirm clocks, wake jobs, callbacks and transport work stop at settlement.

## 3. Qualify sustained operation

- [x] 3.1 Expose per-room lag, debt, throughput and overrun diagnostics. Force six steps of debt while another room runs, recover before one second and then sustain lag for one second. Verify admission reopens only in the first run and drain starts once in the second.
- [x] 3.2 Measure warmed 60-second idle and full 32-slot runs with real clients. Report 3,600 ±1 ticks, p99 deadline error ≤1 interval, 30 Hz snapshot interval p95 ≤50 ms and p99 ≤100 ms. Count all stalls and record host, workload and overruns.
- [x] 3.3 Run a waiting rollback session, a paused local game and the Worker room tests. Check single-stepper behavior, Worker bundling and one WSS stream on Web, WeChat and Douyin. Run `bun run check`, `bun test packages/server packages/net packages/core packages/platform` and `openspec validate --all --strict --no-interactive`.

## Qualification measurements

2026-12-24, Apple M5 Pro (18 cores, 64 GiB), macOS 27.2.1, Bun 1.5.0, Effect 4.2.0. Each run used a fresh bundled server, one 60 Hz room, 32 shared entities with a single unsigned counter each and 30 Hz snapshots. Ticketed clients used real loopback WebSockets and joinWorld in the same Bun process. The idle observer received static state. At full load all 32 counters advanced every step and all 32 clients received every entity. Client frames ran on a 16 ms timer. Each run warmed for 5.1 seconds before a 60-second monotonic window.

| Workload         | Consecutive ticks | Deadline error p99 / max (ms) | Client intervals | Snapshot p95 / p99 / max (ms) | Max step gap (ms) |
| ---------------- | ----------------- | ----------------------------- | ---------------- | ----------------------------- | ----------------- |
| Idle, 1 client   | 3,600 (307–3,906) | 1.777 / 5.979                 | 1,799            | 34.196 / 34.470 / 39.450      | 21.635            |
| Full, 32 clients | 3,600 (307–3,906) | 2.489 / 8.902                 | 57,568           | 34.606 / 35.433 / 41.477      | 21.564            |

Deadline error measures step start against the absolute deadline. Client intervals pool consecutive receive gaps within each socket, using nearest-rank percentiles. Both runs had zero step overruns, missed tick numbers, errors above one step interval, coalesced boundaries, step gaps above 50 ms, snapshot gaps above 50 or 100 ms and disconnected clients.

The four-package suite passed 524 tests with 13 conditional skips (native library, PostgreSQL and Redis). Worker room and browser-target bundle checks passed. Web, WeChat and Douyin verified one binary WSS stream per connection using platform host fixtures. The loopback workload used plain WS. The requested verification scope superseded the full workspace run, which was stopped after unrelated 5-second test timeouts.
