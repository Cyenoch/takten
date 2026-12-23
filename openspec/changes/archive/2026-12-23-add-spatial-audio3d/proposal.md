# Proposal

## Why

A player standing under a bridge should hear the lift above, hear it move to the other ear when turning and hear it fade behind a wall. Takten currently positions sounds with two coordinates and a horizontal pan axis.

## What Changes

- Support moving 3D emitters, oriented listeners, simulation events and immediate positioned sounds in the current mixer. Listen from the displayed camera or an independent actor.
- Resolve distance, direction and split-screen selection once per source. Share voice limits, buses, variation, cooldowns and timeline behavior with existing sounds.
- Preserve the playback position of virtualized 2D and 3D loops. Let a game supply current split-screen listener poses before immediate playback without writing derived transforms.
- Offer bounded occlusion through committed physics. Report effective output capabilities and preserve distance and obstruction gain on devices with limited panning.
- Show which listener, obstacle and output path affected a sound. Keep gameplay hearing under AI control.

## Capabilities

### Modified Capabilities

- `system-audio-mixing` defines planar and spatial selection, playback, occlusion, capability and lifecycle behavior.
- `module-editor-launcher` adds spatial audition and read-only sound inspection.

## Impact

`@takten/audio` owns the mix. Web Audio, mini-game, native and silent devices share a single voice lifecycle per App. Optional view and physics integrations consume existing contracts. A static `Camera3D` and primitive colliders suffice. A rig supplies the same displayed view.

The first route follows a looping lift and a one-shot beacon through a closing gate, then replays the route silently. See the [design](design.md) and [tasks](tasks.md).
