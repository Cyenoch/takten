# CharacterController3D

Component of @takten/physics3d.

Move a kinematic body with one solid capsule. Additional child colliders must be sensors.

## Fields

- `skin` (Skin width): number of at least 0 in m. Default: `0.01`. Separation from obstacles in metres.
- `mass`: number of at least 0 in kg. Default: `70`. Mass for pushing other bodies in kilograms.
- `maxSlope`: angle in radians from 0 to 1.5707963267948966. Default: `0.7853981633974483`. Steepest climbable slope in radians.
- `minSlide`: angle in radians from 0 to 1.5707963267948966. Default: `0.7853981633974483`. Minimum slope for sliding in radians.
- `stepHeight`: number of at least 0 in m. Default: `0`. Maximum step height in metres. Zero disables stepping.
- `stepWidth`: number of at least 0 in m. Default: `0.2`. Minimum landing width in metres.
- `snap` (Ground snap): number of at least 0 in m. Default: `0`. Snap distance to the ground in metres. Zero disables snapping.
- `groundSurface`: integer from 0 to 65535. Default: `0`. System state. Read only. Current supporting collider surface, zero while airborne.

## Example

From the preset Character 3D (`physics3d/character`):

```json
{
  "Transform3D": {},
  "RigidBody3D": {
    "type": "kinematic"
  },
  "Collider3D": {
    "shape": "capsule"
  },
  "CharacterController3D": {}
}
```
