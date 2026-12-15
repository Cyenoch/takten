## Context

Simulation tweens are ECS entities (`Tween`, `TweenGroup`) advanced by `TweenPlayer` in fixed steps. A tween already has `delay` (steps) and starts at `elapsed = -delay`; a group had no delay.

## Goals / Non-Goals

**Goals:** stagger for parallel groups of tweens or nested groups; deterministic, restorable, no extra entities.

**Non-Goals:** per-member stagger functions (the presentation `MotionPool` has them; simulation code can pass explicit per-member delays); stagger in sequences (members already run one after another).

## Decisions

- **Stagger runs on the group's clock.** `TweenGroup.stagger` holds whole steps and `TweenGroup.elapsed` the steps of the current round. Each member's place in the group is stored in a `slot` field of its `Tween` or `TweenGroup` row when `group()` creates the group, so a member that is cancelled or loses its target does not move the later members forward. In `playRound`, member `k` (by slot) is skipped (still running) until `elapsed` reaches `k * stagger`, then receives only the part of the step's time past its start. Member speeds therefore do not change the spacing, already running members are never rewound, and `resetMembers` zeroes `elapsed` so every round of the group, and of any enclosing loop, staggers again. Rejected: adding `k * stagger` to member delays, which runs in each member's own time (a member at speed 2 would start twice as early) and rewinds members that already run; wrapping each member in `sequence(tweenWait, member)`, which spends a group row per member.
- **Group delay is consumed in the group's own time** at the top of `advanceGroup`, before rounds; `reset` refills `wait` from `delay`, so `restartTween` and enclosing loops wait again. Time left over after the wait goes to the members in the same step, so a call at the start of a delayed group fires on the step the wait ends, like a call after a tween's delay.
- **Ownership and targets:** only `@takten/tween` changes; it is a runtime package for Web and mini-game targets and stays free of Effect and Bun APIs.

## Risks / Trade-offs

- `TweenGroup` schema change invalidates older snapshots of worlds with groups; the engine has no persisted tween snapshots to migrate.
