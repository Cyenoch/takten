# Velocity2D

Component of @takten/physics2d.

World units per second, radians per second.

## Fields

- `vx` (Velocity X): number in px/s. Default: `0`.
- `vy` (Velocity Y): number in px/s. Default: `0`.
- `angular` (Angular velocity): number in rad/s. Default: `0`.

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
