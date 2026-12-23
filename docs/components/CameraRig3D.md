# CameraRig3D

Component of @takten/camera.

Attach to Camera3D. Angles are radians. Positive pitch raises the eye above the pivot.

## Fields

- `subject`: id of an entity, or null. Default: `null`.
- `mode`: one of `"follow"`, `"orbit"`. Default: `"follow"`.
- `frame` (Offset space): one of `"subject"`, `"world"`. Default: `"world"`. Coordinate frame of the pivot and eye offsets.
- `pivotX`: number in m. Default: `0`.
- `pivotY`: number in m. Default: `0`.
- `pivotZ`: number in m. Default: `0`.
- `offsetX`: number in m. Default: `0`. Only has an effect if `mode` is `"follow"`.
- `offsetY`: number in m. Default: `0`. Only has an effect if `mode` is `"follow"`.
- `offsetZ`: number in m. Default: `5`. Only has an effect if `mode` is `"follow"`.
- `yaw`: angle in radians. Default: `0`. Only has an effect if `mode` is `"orbit"`.
- `pitch`: angle in radians from -1.5707963267948966 to 1.5707963267948966. Default: `0`. Only has an effect if `mode` is `"orbit"`.
- `distance`: number of at least 0 in m. Default: `5`. Only has an effect if `mode` is `"orbit"`.
- `minPitch`: angle in radians from -1.5707963267948966 to 1.5707963267948966. Default: `-1.5707963267948966`. Only has an effect if `mode` is `"orbit"`.
- `maxPitch`: angle in radians from -1.5707963267948966 to 1.5707963267948966. Default: `1.5707963267948966`. Only has an effect if `mode` is `"orbit"`.
- `minDistance`: number of at least 0.001 in m. Default: `0.1`. Only has an effect if `mode` is `"orbit"`.
- `maxDistance`: number of at least 0.001 in m. Default: `1000`. Only has an effect if `mode` is `"orbit"`.
- `smoothing`: number of at least 0 in s. Default: `0`. Pivot lag in seconds.
- `clock`: one of `"real"`, `"scaled"`. Default: `"scaled"`.
- `protect` (Protect near plane): true or false. Default: `false`. Sweep a box enclosing the eye and near plane through the committed Physics3D scene.
- `margin`: number of at least 0 in m. Default: `0.03`. Only has an effect if `protect` is `true`.
- `recovery`: number of at least 0 in s. Default: `0.2`. Only has an effect if `protect` is `true`. Seconds to ease back out after an obstruction clears.
- `layers`: integer from 0 to 65535. Default: `65535`. Only has an effect if `protect` is `true`.
- `mask`: integer from 0 to 65535. Default: `65535`. Only has an effect if `protect` is `true`.
- `exclude`: id of an entity, or null. Default: `null`. Only has an effect if `protect` is `true`. Optional additional rigid body or collider in the simulation World.

## Example

With the defaults:

```json
{
  "CameraRig3D": {}
}
```
