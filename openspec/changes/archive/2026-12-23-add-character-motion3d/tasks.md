# Tasks

## 1. Ownership and timing

- [x] 1.1 Declare opt-in motor settings, restorable owner and intent records and the committed result in the two physics features. Exercise invalid bodies, competing direct input, owner handoff and an unbound low-level controller.
- [x] 1.2 Place resolution after extraction and before physics and publish results before dependent animation. Test available plugin orders and one versus four subdivisions for a 0.25 m combined request and a single push.
- [x] 1.3 Implement eligible-step jump buffering, grace and release. Test the last accepted and first rejected steps, held input, pause, local freeze, drop-through and a mid-window restore. Document how input consumption avoids a second buffer.

## 2. Spatial motion

- [x] 2.1 Combine planar acceleration, braking, gravity and independent displacement on a capsule. Verify launch, braking, ceiling cancellation, falling and one landing through the public controller result.
- [x] 2.2 Preserve pending displacement across placement. Check teleport with both velocity policies, stale support removal and a new owner taking control on the same step.
- [x] 2.3 Derive support-relative travel from actual carry. Verify an idle and a walking rider on a rotating lift, clipping, support transfer, destruction, reused slots and suffix hashes after restore.
- [x] 2.4 Document the motor channels and heading ownership. Run the example configuration headlessly and confirm the character follows the requested facing while its body stays under controller authority.

## 3. Planar motion

- [x] 3.1 Use the existing 2D slide solver once with separate transient displacement. Verify zero-up diagonal travel, a squashed circle, child filters, one-way drop-through and one external push on both production backends.
- [x] 3.2 Resolve bounded corner correction with complete sweeps. Compare early versus held jump apex, an allowed lip, a blocked lateral path and a gap just outside the configured limit.
- [x] 3.3 Measure belt and platform carry and penetration correction separately. Document units and compare idle, clipped and walking gait against actual travel, including a restore during a ride.

## 4. Animation and inspection

- [x] 4.1 Bind an extracted model stride and yaw in the declared basis. Verify a quarter turn on a 0.1-scale child, loop crossing, a blocked stride, cue order, interrupted placement and invalid or duplicate producers.
- [x] 4.2 Bind a planar root track through the existing motion conversion. Verify a transformed lunge on a conveyor, wall contact and zero displacement on visual seek.
- [x] 4.3 Feed the last solved gait to the next animation advance. Compare sockets, support, gait and cues in headless, hidden and multi-view runs. Inspect the same values through playtest rewind and document the readback timing.

## 5. Playable verification

- [x] 5.1 Move Sunshift's vertical integration, buffered input and stride calculation to the motor. Verify the 432-step delivery and 10,800-step stress route, compare transitions and explain any replay identity change before updating fixtures.
- [x] 5.2 Move Lampwright's steering and push composition to the planar motor while retaining damage and push decay rules. Run `examples/lampwright/src/lampwright.test.ts` and check a blocked attack and a replayed knockback.
- [x] 5.3 Verify restore and late join on qualified backends and compare Web, mini-game host, desktop and headless traces. Run `bun run check` and strict OpenSpec validation.
