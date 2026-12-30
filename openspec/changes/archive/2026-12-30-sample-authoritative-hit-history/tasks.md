# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for tasks 3.1, 3.2. The notes below preserve the original test results and any measurements still outstanding at closure.

## 1. Capture and select committed history

- [x] 1.1 Expose and document the bounded capsule history and borrowed sample lifetime. Capture placement and every successful step. Test reused caller storage, reordered actors, a failed write, a failed step, capacity exhaustion and wrap after 16 columns.
- [x] 1.2 Implement exact and fractional sampling. Check X = 2.5 for a quarter between 2 and 4, an exact newest tick, missing successors, identity reuse, death, teleport and respawn. Verify one actor's discontinuity leaves others eligible.
- [x] 1.3 Compute the trusted age window and integer fraction bounds at the server input boundary. Test H = 120, the exact 108 limit, one unit older, future and missing requests, excessive wait, high jitter and server actors. Verify an admissible ten-tick age receives no second latency deduction.
- [x] 1.4 Record selected time, evidence and fallback reason. Replay after same-tick restore and a different network trace with a reconstructed prefix. Verify identical adjudications and projection hashes and a precise failure when required evidence is missing.

## 2. Resolve static cover and historical contacts

- [x] 2.1 Add and document deterministic ray-to-upright-capsule distance in `@takten/math`. Differentially test against stationary committed physical capsules with identical dimensions. Cover inside, zero half-height, parallel, cap, tangent, seam, non-unit direction and range limits. Report numerical tolerance and the ±1 cm edge cases.
- [x] 2.2 Compose the filtered committed first-hit query with the history visitor. Test equal cover and target distance, equal targets in both orders, self exclusion, sensors and current actor proxies. Verify cover wins ties and queries, events and solver state stay intact.
- [x] 2.3 Invalidate historical eligibility for a changing blocker and check the recorded current-time decision. Recheck current life for each ray in a burst, including a nearer actor eliminated on the previous ray and a target outside replication visibility.

## 3. Integrate authoritative game rules

- [x] 3.1 Use the normal Frostline input and firing path for two moving players and a bot. Verify one authoritative muzzle and ammo charge per shot, unchanged current-time explosions and pickups, no duplicate damage and no hidden identities in recipient feedback.
- [x] 3.2 Run the seeded 32-slot workload through headless authority and Web, WeChat and Douyin clients. Record bytes, clipping rate, fallback counts and per-shot outcomes. Verify clean scene disposal and run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.

### Verification evidence

- The committed Rapier reference covered 44 casts with a 1 mm tolerance. The side and cap probes at tangency and at ±1 cm agreed on hit or miss for both capsule and sphere. The equal-distance wall won. A wall moved into a scatter volley stopped all eight pellets.
- The headless Frostline run used seed 42 and 32 actors. With Web, WeChat and Douyin project overlays, the same five shots led to hash `2173388998` at step 46, 25 rounds left and 72 damage. One of five shots clipped. One used an estimate and one used the latest committed boundary. Scene disposal released the samples.
- Each run kept 16,384 bytes of pose rows, 1,024 staging bytes and 3,328 bytes of authority timing input. The 46-step recording was 4,931 bytes. Local release builds produced 19,033,011 bytes for Web, 14,933,007 for WeChat and 12,676,531 for Douyin. These are build sizes. Live traffic and two independently controlled seats require the predicted input and presentation paths.
- To reproduce the input sequence, start the match, place bot 1 at (0, 0.84, 23) after two steps and aim the player along +Z. Hold fire from boundary 16, submitting one view every six steps. Measured views use 100 ms RTT, 50 ms buffer, one step of wait and zero jitter. Request (6, 64), then (0, 0), omit the third request, use unavailable timing for the fourth and server control for the fifth.

| Committed boundary | Decision  | Sample tick | Fraction | Outcome          |
| ------------------ | --------- | ----------- | -------- | ---------------- |
| 16                 | requested | 6           | 64       | Bot 1, 24 damage |
| 22                 | clipped   | 10          | 251      | Bot 1, 24 damage |
| 28                 | estimated | 18          | 0        | Bot 1, 24 damage |
| 34                 | latest    | 34          | 0        | Miss             |
| 40                 | server    | 40          | 0        | Miss             |
