# CharacterMotor3D

Component of @takten/physics3d.

Optional world-space locomotion for a kinematic capsule. Speeds are metres per second.

## Fields

- `acceleration`: number in m/s². Default: `0`. Zero acceleration or braking selects immediate response.
- `braking` (Braking deceleration): number in m/s². Default: `0`.
- `gravityScale`: number. Default: `1`.
- `jumpSpeed`: number in m/s. Default: `0`.
- `releaseSpeed` (Rise speed limit on release): number in m/s. Default: `0`.
- `bufferSteps` (Jump buffer steps): integer from 0 to 65535. Default: `0`.
- `graceSteps` (Jump grace steps): integer from 0 to 65535. Default: `0`.
- `verticalLaunch` (Clear horizontal velocity on takeoff): true or false. Default: `false`.
- `heading`: angle in radians. Default: `0`.
- `frozen` (Motion frozen): true or false. Default: `false`. System state. Read only.
- `owner` (Controller ID): integer of at least 0. Default: `1`. System state. Read only.
- `generation` (Control generation): number. Default: `0`. System state. Read only.
- `intentStep` (Input step): integer of at least 0. Default: `0`. System state. Read only.
- `intentMode` (Input mode): one of `"motor"`, `"velocity"`. Default: `"motor"`. System state. Read only.
- `desiredHalfHeight` (Target capsule half-height): number in m. Default: `0`. System state. Read only.
- `desiredX` (Target velocity X): number in m/s. Default: `0`. System state. Read only.
- `desiredY` (Target velocity Y): number in m/s. Default: `0`. System state. Read only.
- `desiredZ` (Target velocity Z): number in m/s. Default: `0`. System state. Read only.
- `intentAcceleration` (Input acceleration): number in m/s². Default: `0`. System state. Read only.
- `facing` (Target heading): angle in radians. Default: `0`. System state. Read only.
- `jumpHeld`: true or false. Default: `false`. System state. Read only.
- `buffered` (Jump buffer steps left): integer of at least 0. Default: `0`. System state. Read only.
- `grace` (Jump grace steps left): integer from 0 to 65535. Default: `0`. System state. Read only.
- `cut` (Jump cut requested): true or false. Default: `false`. System state. Read only.
- `teleport` (Teleport velocity policy): one of `"clear"` (Clear velocity), `"keep"` (Keep velocity), `"none"` (No teleport). Default: `"none"`. System state. Read only.
- `rootStep` (Root motion step): integer of at least 0. Default: `0`. System state. Read only.
- `rootX` (Root displacement X): number in m. Default: `0`. System state. Read only.
- `rootY` (Root displacement Y): number in m. Default: `0`. System state. Read only.
- `rootZ` (Root displacement Z): number in m. Default: `0`. System state. Read only.
- `rootYaw` (Root yaw delta): angle in radians. Default: `0`. System state. Read only.
- `replacePlanar` (Root motion replaces planar movement): true or false. Default: `false`. System state. Read only.
- `vx` (Velocity X): number in m/s. Default: `0`. System state. Read only.
- `vy` (Velocity Y): number in m/s. Default: `0`. System state. Read only.
- `vz` (Velocity Z): number in m/s. Default: `0`. System state. Read only.
- `step` (Motion solve step): integer of at least 0. Default: `0`. System state. Read only.
- `source` (Movement source): one of `"motor"`, `"velocity"`. Default: `"motor"`. System state. Read only.
- `phase` (Movement phase): one of `"falling"`, `"placement"`, `"rising"`, `"supported"` (Grounded). Default: `"placement"`. System state. Read only.
- `takeoff` (Took off this step): true or false. Default: `false`. System state. Read only.
- `landed` (Landed this step): true or false. Default: `false`. System state. Read only.
- `support` (Supporting entity): id of an entity, or null. Default: `null`. System state. Read only.
- `relativeVx` (Relative velocity X): number in m/s. Default: `0`. System state. Read only.
- `relativeVy` (Relative velocity Y): number in m/s. Default: `0`. System state. Read only.
- `relativeVz` (Relative velocity Z): number in m/s. Default: `0`. System state. Read only.
- `gait` (Relative planar speed): number in m/s. Default: `0`. System state. Read only.

## Example

With the defaults:

```json
{
  "CharacterMotor3D": {}
}
```
