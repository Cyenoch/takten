# SimParticles

Component of @takten/particles.

Particles that gameplay depends on: embers that burn, coins to collect. They move in the simulation step, all
their state is in this component, and their randomness comes from `world.rng`, so they replay and roll back.
Read them with `eachSimParticle`.

## Fields

- `effect` (Particle effect): path of a particle, or "" for none. Default: `""`. Edit in the source document. Handle from `Particles.effects`; 0 emits nothing.
- `emitting`: true or false. Default: `true`. Off: no new particles, the living ones finish.
- `speed` (Playback speed): number of at least 0. Default: `1`. Factor for time.
- `amount` (Amount factor): number of at least 0. Default: `1`. Factor for how many are emitted.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`. These mean the same as in `Sprite`.
- `alpha`: number from 0 to 1. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `zIndex`: integer. Default: `0`.
- `visible`: true or false. Default: `true`.
- `time` (Time in the cycle): number in s. Default: `0`. System state. Read only. Seconds into the emission cycle. Set it to 0 to emit from the start again.
- `carry`: number. Default: `0`. System state. Read only.
- `clock`: number in s. Default: `0`. System state. Read only. Seconds played in all, for turbulence that drifts.
- `count` (Living particles): integer from 0 to 65535. Default: `0`. System state. Read only.
- `started`: true or false. Default: `false`. System state. Read only.
- `x`: object with up to 64 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `y`: object with up to 64 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `vx`: object with up to 64 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `vy`: object with up to 64 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `rotation`: object with up to 64 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `age`: object with up to 64 items in the order of their keys, each: number in s. Default: empty. System state. Read only.
- `life`: object with up to 64 items in the order of their keys, each: number in s. Default: empty. System state. Read only.
- `seed`: object with up to 64 items in the order of their keys, each: integer of at least 0. Default: empty. System state. Read only.

## Example

From the preset Simulated (`particles/simulated`):

```json
{
  "Transform2D": {},
  "SimParticles": {}
}
```
