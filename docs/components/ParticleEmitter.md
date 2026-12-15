# ParticleEmitter

Component of @takten/particles.

Particles for the eye: smoke, sparks, rain. They live outside the World and move with the display, so they cost
nothing in snapshots and never affect the simulation. What is left of them finishes after the entity is gone.

A rollback that brings the same entity back continues its particles instead of starting them twice.

## Fields

- `effect` (Particle effect): path of a particle, or "" for none. Default: `""`. Handle from `Particles.effects`; 0 emits nothing.
- `emitting`: true or false. Default: `true`. Off: no new particles, the living ones finish.
- `speed` (Playback speed): number of at least 0. Default: `1`. Factor for time.
- `amount` (Amount factor): number of at least 0. Default: `1`. Factor for how many are emitted.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`. These mean the same as in `Sprite`.
- `alpha`: number from 0 to 1. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `zIndex`: integer. Default: `0`.
- `visible`: true or false. Default: `true`.
- `restart` (Restart counter): integer of at least 0. Default: `0`. Raise it to play an effect again from the start; the particles still alive stay.

## Example

From the preset Emitter (`particles/emitter`):

```json
{
  "Transform2D": {},
  "ParticleEmitter": {}
}
```
