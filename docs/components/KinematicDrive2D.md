# KinematicDrive2D

Component of @takten/physics2d.

Drives a root kinematic body towards a separate simulation entity. Write its driver's Transform2D
during update, or select a path or clip sampler. Physics owns the deck's Transform2D and Velocity2D.

## Fields

- `driver` (Driver entity): id of an entity, or null. Default: `null`. Full simulation entity ID, including generation.
- `source` (Motion source): one of `"clip"` (Animation clip), `"path"`, `"pose"` (Entity pose). Default: `"pose"`.
- `place` (Place directly): true or false. Default: `false`. Place at the next target without crossing the gap. Cleared after sampling.
- `phase` (Drive phase): one of `"following"`, `"holding"` (Holding pose), `"placing"`, `"released"`. Default: `"released"`. System state. Read only.
- `boundDriver` (Bound driver entity): id of an entity, or null. Default: `null`. System state. Read only.
- `boundSource` (Bound motion source ID): integer from 0 to 255. Default: `0`. System state. Read only.
- `sampleStep`: number. Default: `-1`. System state. Read only.
- `solvedStep`: number. Default: `-1`. System state. Read only.
- `targetX` (Target position X): number in px. Default: `0`. System state. Read only.
- `targetY` (Target position Y): number in px. Default: `0`. System state. Read only.
- `targetRotation`: angle in radians. Default: `0`. System state. Read only.
- `solvedX` (Solved position X): number in px. Default: `0`. System state. Read only.
- `solvedY` (Solved position Y): number in px. Default: `0`. System state. Read only.
- `solvedRotation`: angle in radians. Default: `0`. System state. Read only.
- `vx` (Velocity X): number in px/s. Default: `0`. System state. Read only.
- `vy` (Velocity Y): number in px/s. Default: `0`. System state. Read only.
- `angular` (Angular velocity): number in rad/s. Default: `0`. System state. Read only.

## Example

With the defaults:

```json
{
  "KinematicDrive2D": {}
}
```
