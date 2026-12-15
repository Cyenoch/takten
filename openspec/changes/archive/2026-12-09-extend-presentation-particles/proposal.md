# Presentation particle recipe controls

## Why

Presentation effects need to reuse the same recipe across different intensities and use textures the renderer creates at runtime.

## What Changes

- Add runtime texture handles, optional ink and velocity stretch.
- Let a burst set emission and size multipliers and choose its clock.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` gains presentation particle recipe controls.

## Impact

`@takten/particles` and `pixiParticles` gain new authoring and rendering options.
