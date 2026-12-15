## Why

Game-specific components used only by presentation clips currently enlarge the recorded simulation arena. Identical simulations can hash differently when the graphical app registers a visual component.

## What Changes

- Register components exclusively in the App's presentation World.
- Expose the presentation component definitions for prefab loading and animation binding.
- Keep presentation clip loading available on headless Apps and support editing prefabs with presentation-only components.

## Capabilities

### Modified Capabilities

- `system-ecs-determinism`
- `module-scene-prefabs`

## Impact

The App builder and animation library gain support for presentation-only components.
