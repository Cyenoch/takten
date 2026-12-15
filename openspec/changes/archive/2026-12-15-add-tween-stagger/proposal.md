## Why

The tween-motion spec requires stagger for fixed-step simulation tweens, but `@takten/tween` only offers sequence and parallel groups; stagger exists only in the presentation `MotionPool`. Wave intros, pickup bursts and other simulation choreography had to nest a `sequence(tweenWait, member)` per member, which spends a `TweenGroup` row per member (capacity 64) and hides the intent.

## What Changes

- `TweenGroupOptions.delay`: seconds a group waits before its first round, restored with the group.
- `parallel(app, members, { stagger })`: member `k` starts `k * stagger` seconds of the group's time into every round, before its own delay; the stagger is rounded to whole steps once so starts are evenly spaced whatever the members' speeds.
- `TweenGroup` gains `delay`, `wait`, `stagger` and `elapsed` fields, and `Tween` and `TweenGroup` gain `slot` (a member's place in its group, kept when other members leave), so the waits live in the Arena and survive rollback.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `system-tween-motion`: adds a requirement for group delay and staggered parallel starts.

## Impact

- `packages/features/tween` (`api.ts`, `components.ts`, `player.ts`, README, tests). The `TweenGroup` schema changes, so snapshots taken before the change do not restore into it.
