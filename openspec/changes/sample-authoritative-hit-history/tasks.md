# Tasks

## 1. Capture and select committed history

- [ ] 1.1 Expose and document the bounded capsule history and borrowed sample lifetime. Capture placement and every successful step. Test reused caller storage, reordered actors, a failed write, a failed step, capacity exhaustion and wrap after 16 columns.
- [ ] 1.2 Implement exact and fractional sampling. Check X = 2.5 for a quarter between 2 and 4, an exact newest tick, missing successors, identity reuse, death, teleport and respawn. Verify one actor's discontinuity leaves others eligible.
- [ ] 1.3 Compute the trusted age window and integer fraction bounds at the server input boundary. Test H = 120, the exact 108 limit, one unit older, future and missing requests, excessive wait, high jitter and server actors. Verify an admissible ten-tick age receives no second latency deduction.
- [ ] 1.4 Record selected time, evidence and fallback reason. Replay after same-tick restore and a different network trace with a reconstructed prefix. Verify identical adjudications and projection hashes and a precise failure when required evidence is missing.

## 2. Resolve static cover and historical contacts

- [ ] 2.1 Add and document deterministic ray-to-upright-capsule distance in `@takten/math`. Differentially test against stationary committed physical capsules with identical dimensions. Cover inside, zero half-height, parallel, cap, tangent, seam, non-unit direction and range limits. Report numerical tolerance and the ±1 cm edge cases.
- [ ] 2.2 Compose the filtered committed first-hit query with the history visitor. Test equal cover and target distance, equal targets in both orders, self exclusion, sensors and current actor proxies. Verify cover wins ties and queries, events and solver state stay intact.
- [ ] 2.3 Invalidate historical eligibility for a changing blocker and check the recorded current-time decision. Recheck current life for each ray in a burst, including a nearer actor eliminated on the previous ray and a target outside replication visibility.

## 3. Integrate authoritative game rules

- [ ] 3.1 Use the normal Frostline input and firing path for two moving players and a bot. Verify one authoritative muzzle and ammo charge per shot, unchanged current-time explosions and pickups, no duplicate damage and no hidden identities in recipient feedback.
- [ ] 3.2 Run the seeded 32-slot workload through headless authority and Web, WeChat and Douyin clients. Record bytes, clipping rate, fallback counts and per-shot outcomes. Verify clean scene disposal and run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.
