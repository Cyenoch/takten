# ParticleEmitter3D

Component of @takten/particles.

A sparse spatial emitter. The program and its particles live only in presentation.

## Fields

- `effect` (Effect handle): integer of at least 0. Default: `0`. Stable handle returned by Particles.effect3D(name).
- `active` (Emitting): true or false. Default: `true`.
- `seed` (Random seed): integer of at least 0. Default: `0`.
- `rateScale` (Emission rate multiplier): number of at least 0. Default: `1`.
- `space` (Particle space): one of `"local"`, `"world"`. Default: `"world"`.
- `clock`: one of `"real"` (Real time), `"scaled"` (Game time). Default: `"scaled"`.

## Example

With the defaults:

```json
{
  "ParticleEmitter3D": {}
}
```
