# CharacterMotor2D

Component of @takten/physics2d.

Fixed-step world-space steering and measured travel in project units.

## Fields

- `acceleration`: number in px/s². Default: `0`. Zero acceleration or braking selects immediate response.
- `braking` (Braking deceleration): number in px/s². Default: `0`.
- `gravityScale`: number. Default: `1`.
- `jumpSpeed`: number in px/s. Default: `0`.
- `releaseSpeed` (Rise speed limit on release): number in px/s. Default: `0`.
- `bufferSteps` (Jump buffer steps): integer from 0 to 65535. Default: `0`.
- `graceSteps` (Jump grace steps): integer from 0 to 65535. Default: `0`.
- `yRatio` (Foot ellipse height-to-width ratio): number. Default: `1`.
- `cornerLimit` (Maximum corner correction): number in px. Default: `0`.
- `cornerIncrement` (Corner correction increment): number in px. Default: `1`.
- `cornerAttempts` (Corner correction attempts): integer from 0 to 65535. Default: `8`.
- `frozen` (Motion frozen): true or false. Default: `false`. System state. Read only.
- `owner` (Controller ID): integer of at least 0. Default: `1`. System state. Read only.
- `generation` (Control generation): number. Default: `0`. System state. Read only.
- `intentStep` (Input step): integer of at least 0. Default: `0`. System state. Read only.
- `desiredX` (Target velocity X): number in px/s. Default: `0`. System state. Read only.
- `desiredY` (Target velocity Y): number in px/s. Default: `0`. System state. Read only.
- `jumpHeld`: true or false. Default: `false`. System state. Read only.
- `buffered` (Jump buffer steps left): integer of at least 0. Default: `0`. System state. Read only.
- `grace` (Jump grace steps left): integer from 0 to 65535. Default: `0`. System state. Read only.
- `cut` (Jump cut requested): true or false. Default: `false`. System state. Read only.
- `pendingX` (Pending extra displacement X): number in px. Default: `0`. System state. Read only.
- `pendingY` (Pending extra displacement Y): number in px. Default: `0`. System state. Read only.
- `rootStep` (Root motion step): integer of at least 0. Default: `0`. System state. Read only.
- `replacePlanar` (Root motion replaces planar movement): true or false. Default: `false`. System state. Read only.
- `rootX` (Root displacement X): number in px. Default: `0`. System state. Read only.
- `rootY` (Root displacement Y): number in px. Default: `0`. System state. Read only.
- `step` (Motion solve step): integer of at least 0. Default: `0`. System state. Read only.
- `phase` (Movement phase): one of `"falling"`, `"placement"`, `"planar"` (Planar movement), `"rising"`, `"supported"` (Grounded). Default: `"placement"`. System state. Read only.
- `takeoff` (Took off this step): true or false. Default: `false`. System state. Read only.
- `landed` (Landed this step): true or false. Default: `false`. System state. Read only.
- `requestedX` (Requested displacement X): number in px. Default: `0`. System state. Read only.
- `requestedY` (Requested displacement Y): number in px. Default: `0`. System state. Read only.
- `achievedX` (Actual displacement X): number in px. Default: `0`. System state. Read only.
- `achievedY` (Actual displacement Y): number in px. Default: `0`. System state. Read only.
- `requestedCarryX` (Requested carry displacement X): number in px. Default: `0`. System state. Read only.
- `requestedCarryY` (Requested carry displacement Y): number in px. Default: `0`. System state. Read only.
- `carryX` (Actual carry displacement X): number in px. Default: `0`. System state. Read only.
- `carryY` (Actual carry displacement Y): number in px. Default: `0`. System state. Read only.
- `beltX` (Conveyor displacement X): number in px. Default: `0`. System state. Read only.
- `beltY` (Conveyor displacement Y): number in px. Default: `0`. System state. Read only.
- `correctionX` (Position correction X): number in px. Default: `0`. System state. Read only.
- `correctionY` (Position correction Y): number in px. Default: `0`. System state. Read only.
- `externalX` (Inherited platform velocity X): number in px/s. Default: `0`. System state. Read only.
- `externalY` (Inherited platform velocity Y): number in px/s. Default: `0`. System state. Read only.
- `relativeVx` (Relative velocity X): number in px/s. Default: `0`. System state. Read only.
- `relativeVy` (Relative velocity Y): number in px/s. Default: `0`. System state. Read only.
- `normalX` (Collision normal X): number. Default: `0`. System state. Read only.
- `normalY` (Collision normal Y): number. Default: `0`. System state. Read only.
- `gait` (Relative planar speed): number in px/s. Default: `0`. System state. Read only.

## Example

With the defaults:

```json
{
  "CharacterMotor2D": {}
}
```
