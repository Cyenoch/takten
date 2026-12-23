# RigidBody3D

Component of @takten/physics3d.

A body at a unit-scale Transform3D. Dynamic and kinematic bodies are spatial roots.

## Fields

- `type`: one of `"dynamic"`, `"fixed"`, `"kinematic"`. Default: `"dynamic"`. Physics drives dynamic bodies. Move a kinematic body by setting its pose before physics.
- `gravityScale`: number. Default: `1`.
- `linearDamping`: number of at least 0. Default: `0`.
- `angularDamping`: number of at least 0. Default: `0`.
- `lockTranslations`: integer from 0 to 7. Default: `0`. Add 1 for X, 2 for Y and 4 for Z.
- `lockRotations`: integer from 0 to 7. Default: `0`. Add 1 for X, 2 for Y and 4 for Z.
- `canSleep`: true or false. Default: `true`.
- `ccd` (Continuous collision detection): true or false. Default: `false`. Enable continuous collision detection for fast motion.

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
