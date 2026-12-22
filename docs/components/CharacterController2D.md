# CharacterController2D

Component of @takten/physics2d.

State of a character moved by `moveAndSlide`. Put it next to `Transform2D`, `Collider2D` and a kinematic
`RigidBody2D` whose `Velocity2D` stays 0: the velocity used for movement is the one here.

## Fields

- `vx` (Velocity X): number in px/s. Default: `0`. Set by the game before `moveAndSlide`, which removes the part blocked by what it hit.
- `vy` (Velocity Y): number in px/s. Default: `0`.
- `upX`: number. Default: `0`. Unit vector away from the floor. (0, 0) is top-down movement: no floors, slopes or steps.
- `upY`: number. Default: `-1`.
- `maxSlope`: angle in radians of at least 0. Default: `0.8`. Steepest walkable floor, in radians.
- `stepHeight`: number of at least 0 in px. Default: `0`. Highest ledge walked up without jumping.
- `snapDistance`: number of at least 0 in px. Default: `4`. How far the ground may drop below a walking character before it counts as falling.
- `skin` (Gap): number of at least 0 in px. Default: `0.5`. Gap kept to every surface.
- `dropThrough`: true or false. Default: `false`. While true, one-way platforms are ignored. Keep it on until the character is clear of the platform's top.
- `pushForce`: number of at least 0. Default: `0`. Strongest force on dynamic bodies it walks into, never making them faster than itself. 0: they are like walls.
- `platformLeave` (Velocity on leaving a platform): one of `"add-upward"` (Add it, except downward), `"add-velocity"` (Add the platform's), `"nothing"`. Default: `"add-velocity"`. One of `PlatformLeave`.
- `grounded`: true or false. Default: `false`. System state. Read only.
- `onWall`: true or false. Default: `false`. System state. Read only.
- `onCeiling`: true or false. Default: `false`. System state. Read only.
- `ground`: id of an entity, or null. Default: `null`. System state. Read only. The collider, or the owner of the static ground, whose tag is in `groundTag`.
- `groundTag`: integer from 0 to 255. Default: `0`. System state. Read only.
- `groundNormalX`: number. Default: `0`. System state. Read only.
- `groundNormalY`: number. Default: `0`. System state. Read only.
- `platformVx` (Platform velocity X): number in px/s. Default: `0`. System state. Read only. Velocity of the ground under it. `vx` and `vy` are relative to this while grounded.
- `platformVy` (Platform velocity Y): number in px/s. Default: `0`. System state. Read only.
- `beltVx` (Belt velocity X): number in px/s. Default: `0`. System state. Read only. The part of it that comes from a belt.
- `beltVy` (Belt velocity Y): number in px/s. Default: `0`. System state. Read only.
- `expectedX`: number in px. Default: `0`. System state. Read only. Where the character and the body of `ground` should be after the physics step.
- `expectedY`: number in px. Default: `0`. System state. Read only.
- `groundX`: number in px. Default: `0`. System state. Read only.
- `groundY`: number in px. Default: `0`. System state. Read only.
- `groundRotation`: angle in radians. Default: `0`. System state. Read only.

## Example

From the preset Character body (`physics2d/character-body`):

```json
{
  "Transform2D": {},
  "Collider2D": {
    "shape": "capsule"
  },
  "RigidBody2D": {
    "type": "kinematic"
  },
  "Velocity2D": {},
  "CharacterController2D": {}
}
```
