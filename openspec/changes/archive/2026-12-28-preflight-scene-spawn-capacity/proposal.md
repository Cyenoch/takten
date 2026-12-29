# Preflight scene spawn capacity

## Why

When a standalone scene exceeds the remaining entity slots or a sparse component limit, `spawnScene` can leave live entities behind without returning an instance. A retry then starts from a different World and can allocate different IDs.

## What Changes

- Expose a read-only ECS check for the slots and sparse rows required by a batch of blueprints.
- Check the complete scene before its first allocation and report `CAPACITY_EXCEEDED` for an insufficient budget.
- Preserve the existing allocation, component and relation order for a scene that fits.

## Capabilities

### New Capabilities

### Modified Capabilities

- `system-ecs-determinism` covers retired slots, reserved IDs and registered sparse store limits in the capacity check.
- `module-scene-prefabs` guarantees that a capacity rejection leaves the original World and its next allocation intact.

## Impact

The change affects immediate scene instantiation in `@takten/scene` and capacity checks in `@takten/ecs`. It uses the existing Arena layout, snapshot format and ECS error details.
