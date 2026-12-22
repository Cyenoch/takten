# Transform3D

Component of @takten/transform.

Local pose relative to the nearest spatial ancestor. Right-handed, +Y up, −Z forward, distances in meters.

## Fields

- `x` (Position X): number in m. Default: `0`.
- `y` (Position Y): number in m. Default: `0`.
- `z` (Position Z): number in m. Default: `0`.
- `qx` (Quaternion X): number. Default: `0`.
- `qy` (Quaternion Y): number. Default: `0`.
- `qz` (Quaternion Z): number. Default: `0`.
- `qw` (Quaternion W): number. Default: `1`.
- `scaleX`: number. Default: `1`.
- `scaleY`: number. Default: `1`.
- `scaleZ`: number. Default: `1`.

## Example

From the preset 3D camera (`camera/camera-3d`):

```json
{
  "Transform3D": {
    "z": 5
  },
  "Camera3D": {}
}
```
