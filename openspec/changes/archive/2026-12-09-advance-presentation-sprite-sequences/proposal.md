# Presentation sprite sequences

## Why

Frame sequences on presentation sprites need the same sampling and completion behavior as simulation sprites.

## What Changes

- Advance `SpriteAnimation` on presentation entities, using scaled frame time.

## Capabilities

### Modified Capabilities

- `system-tween-motion` gains presentation sprite sequence playback.

## Impact

`@takten/sprite` updates presentation sprite textures before drawing. Existing simulation sequences continue to advance in fixed steps.
