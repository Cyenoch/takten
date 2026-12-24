# Tasks

## 1. Attribute and retain attachments (B1, BUG-001, PERF-005)

- [ ] 1.1 Trace actual creation and deletion sites using change 01 across draw, post, publication, sample and refresh. Reproduce the 256-square one-pass workload and record baseline writes, live readers and backend calls.
- [ ] 1.2 Extend graph and pool keys and document attachment descriptors. Alternate equal-size faces, mip levels, sample counts and planar insets. Verify isolated reference pixels, restored device state and rejection of cyclic producers.
- [ ] 1.3 Implement version leases for held targets, picks and in-flight commands. Exercise simultaneous readers, refresh failure, resize, loss and recovery. Verify valid previous pixels or explicit unavailability and one retirement per allocation.
- [ ] 1.4 Eliminate measured steady-state churn. Verify at most two full color writes plus screen composition, zero warmed framebuffer creates or deletes for 600 frames, and baseline live counts after 50 cycles and teardown.

## 2. Preserve texture semantics (BUG-004)

- [ ] 2.1 Share compatible color storage and isolate sampler state. Verify separate wrap modes, a 64 MiB base and at most 86 MiB including mips for a standalone 4096-square RGBA8 source.
- [ ] 2.2 Cache required eight-bit conversions by role, region and version. Test rotated trim, orientation, masks, translucent edges, dirty versions and simultaneous held reads. Publish distinct scratch, mip and environment estimates in the resource report.

## 3. Retain actors and batches (B4, BUG-003, PERF-004, PERF-007)

- [ ] 3.1 Implement and document actor state and bounded dormant eviction. Toggle 32 actors 100 times under two cameras. Verify no warm skeleton reclones, no hidden uploads, valid secondary-view poses and zero spatial and shadow draws on a hidden-world title.
- [ ] 3.2 Exhaust actor, upload and material budgets and cancel a load during source replacement. Verify deterministic victim selection, valid surviving leases, no stale resurrection and release of private data after teardown.
- [ ] 3.3 Retain geometric instance capacity and pick mappings. Alternate 63 and 65 plants, reuse an ID slot and sustain low occupancy for 120 frames. Verify a single growth and accurate capacity, uploads and identity.
- [ ] 3.4 Batch adjacent compatible transparent runs after per-view ordering. Compare 98 alternating blended objects with individually drawn reference pixels and picks in both directions. Verify explicit fallback evidence for incompatible transforms and skinning.

## 4. Integrate the renderer

- [ ] 4.1 Retire Frostline proxy pools as change 02 bindings take ownership. Replay the 720p trace and meet idle, combat and cutaway means of 65, 90 and 95 draws or fewer with matching workload and quality.
- [ ] 4.2 Exercise planar and mixed targets, affected Eggsplode paths, Web, WeChat and Douyin WebGL2, optional browser WebGPU and headless inspection. Check full-resolution captures and matched device recreation. Run `bun run check`, `bun run test` and strict OpenSpec validation.
