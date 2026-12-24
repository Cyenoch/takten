# Tasks

## 1. Drive absolute room deadlines

- [ ] 1.1 Implement the manager's monotonic epoch, phase transitions and exact integer deadline calculation. Use Effect TestClock to exercise early, exact, late and fractional-millisecond wakes at 30 and 60 Hz. Verify consecutive committed ticks and zero waiting debt.
- [ ] 1.2 Install a single managed replication stepper and consume quotas through the existing manual frame. Compare 0, 1, 3 and 2 steps under different frame durations with an identical input trace. Assert actual per-frame counts, fixed dt, one frame callback and equal projections.
- [ ] 1.3 Bound catch-up to three steps per turn. Inject seven overdue steps, a terminal signal during the first step and a fault during the second in separate runs. Verify yields, successful prefixes, no tentative snapshot and one settlement. Document step ownership and limits.

## 2. Service idle links and publish results

- [ ] 2.1 Pass a continuous network clock and service waiting frames. Connect two peers, answer idle probes on one and withhold Hello on the other. After ten seconds verify five-second expiry, zero gameplay ticks and a single on-time first step after start.
- [ ] 2.2 Schedule snapshots by crossed committed ticks. Capture all seven history and result records across the catch-up case and verify one latest state per eligible turn, original cadence and ordered results even when a snapshot is deferred.
- [ ] 2.3 Continue the epoch across running-to-draining transitions. Test deadline, idle and grace processing during waits and cancellation. Confirm clocks, wake jobs, callbacks and transport work stop at settlement.

## 3. Qualify sustained operation

- [ ] 3.1 Expose per-room lag, debt, throughput and overrun diagnostics. Force six steps of debt while another room runs, recover before one second and then sustain lag for one second. Verify admission reopens only in the first run and drain starts once in the second.
- [ ] 3.2 Measure warmed 60-second idle and full 32-slot runs with real clients. Report 3,600 ±1 ticks, p99 deadline error ≤1 interval, 30 Hz snapshot interval p95 ≤50 ms and p99 ≤100 ms. Count all stalls and record host, workload and overruns.
- [ ] 3.3 Run a waiting rollback session, a paused local game and the Worker room tests. Check single-stepper behavior, Worker bundling and one WSS stream on Web, WeChat and Douyin. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.
