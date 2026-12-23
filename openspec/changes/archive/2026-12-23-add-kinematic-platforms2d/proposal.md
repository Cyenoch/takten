# Proposal

## Why

A crate slips off a lift that follows an authored path while a character on the same lift rides along. Both supported production solvers can carry the crate when given platform velocity. Level authors need that behavior from a path or a simulation clip.

## What Changes

- Bind a kinematic platform to a separate simulation target. Sample the next world pose before character motion and let contacts transfer motion to dynamic riders through the solver.
- Define how waits, reversals, rotation, jumps between path endpoints, teleports and release affect carry and contact velocity.
- Validate competing writers and expose requested and achieved motion at the same fixed step. Preserve existing direct placement and velocity control for unbound bodies.
- Prove path and animation behavior with a crate and rider on the same deck, including a restore while stopped at a marker.

## Capabilities

### Modified Capabilities

- `system-physics2d` defines target ownership, contact motion and discontinuities.
- `system-tween-motion` defines sampling and marker timing for platform drivers.

## Impact

`@takten/physics2d` owns the binding and uses the existing Box2D and Rapier velocity paths. `@takten/path` and `@takten/animation` own their clocks and samples. Games can use the current character controller or adopt the motor in `add-character-motion3d` independently.

The first route drives a 2D shuttle in a game scene using a path, then a clip. See the [design](design.md) and [tasks](tasks.md).
