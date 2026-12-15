## Why

Authored visual sequences need frame-time playback and externally driven scrubbing. They should run on the presentation World and deliver named markers to frame callbacks.

## What Changes

- Play authored clip players and state machines on the presentation World using real or scaled frame time.
- Seek from an external clock and deliver named markers during playback.
- Preview and edit the same clip and marker keys in the prefab timeline.

## Capabilities

### Modified Capabilities

- `system-ecs-determinism` specifies animation playback on the presentation World.
- `module-scene-prefabs` specifies preview and editing for presentation clips.

## Impact

`@takten/animation` owns clip playback and authored marker data. The timeline editor uses its pose sampler.
