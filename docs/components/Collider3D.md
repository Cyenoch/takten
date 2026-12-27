# Collider3D

Component of @takten/physics3d.

One shape in the local frame, attached to the nearest RigidBody3D on this entity or an ancestor.

## Fields

- `shape`: one of `"box"`, `"capsule"`, `"compound"` (Fixed compound), `"cylinder"`, `"heightfield"`, `"hull"` (Convex hull), `"sphere"`, `"trimesh"` (Triangle mesh). Default: `"box"`.
- `hx` (Half extent X): number of at least 0 in m. Default: `0.5`. Only has an effect if `shape` is `"box"`. Box half-extents in metres.
- `hy` (Half extent Y): number of at least 0 in m. Default: `0.5`. Only has an effect if `shape` is `"box"`.
- `hz` (Half extent Z): number of at least 0 in m. Default: `0.5`. Only has an effect if `shape` is `"box"`.
- `radius`: number of at least 0 in m. Default: `0.5`. Only has an effect if `shape` is `"sphere"` or `"capsule"` or `"cylinder"`.
- `halfHeight`: number of at least 0 in m. Default: `0.5`. Only has an effect if `shape` is `"capsule"` or `"cylinder"`. Half the height along local Y, excluding the rounded ends of a capsule.
- `density`: number of at least 0 in kg/m³. Default: `1`. Kilograms per cubic metre. Sensors contribute zero mass.
- `friction`: number of at least 0. Default: `0.5`.
- `restitution`: number from 0 to 1. Default: `0`.
- `sensor`: true or false. Default: `false`. Report intersections without a physical response.
- `surface`: integer from 0 to 65535. Default: `0`. Project-defined surface tag. Zero denotes an untagged shape.
- `membership`: names from the project's `physics3d` list, separated by spaces. Default: index 0. Collision layers occupied by this shape.
- `filter`: names from the project's `physics3d` list, separated by spaces. Default: all. Layers to interact with. Both shapes must admit the other.
- `geometry`: string. Default: `""`. Only has an effect if `shape` is `"hull"` or `"trimesh"` or `"heightfield"` or `"compound"`. Use a shape name from the project's geometryCatalog3D for hulls, fixed triangle surfaces, fixed heightfields and fixed compounds. An empty name selects no geometry. ECS stores its index or -1.

### Local pose

- `x` (Offset X): number in m. Default: `0`. Local offset in metres.
- `y` (Offset Y): number in m. Default: `0`.
- `z` (Offset Z): number in m. Default: `0`.
- `qx` (Rotation X): number. Default: `0`. Local orientation as a unit quaternion.
- `qy` (Rotation Y): number. Default: `0`.
- `qz` (Rotation Z): number. Default: `0`.
- `qw` (Rotation W): number. Default: `1`.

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
