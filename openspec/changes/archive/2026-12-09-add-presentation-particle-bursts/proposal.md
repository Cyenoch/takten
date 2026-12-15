## Why

Presentation effects need to keep moving during hit-stop. Lifted particles also need a ground contact cue for presentation work such as decal placement.

## What Changes

Expose a presentation burst API with optional vertical motion and a first-ground-contact callback.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` gains real-time presentation bursts and ground contact cues.

## Impact

`@takten/particles` reuses its one-shot playback and budget across runtime targets.
