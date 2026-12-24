# CameraShake

Component of @takten/camera.

How a camera shakes on this device, after `LocalCamera.shake` and `kick`. Only the picture moves, never the transform.

## Fields

- `decay` (Decay per second): number of at least 0. Default: `1.5`. Trauma lost per second.
- `maxOffset`: number of at least 0 in px. Default: `16`. World units at trauma 1.
- `maxRotation`: angle in radians of at least 0. Default: `0.04`. Radians at trauma 1.
- `frequency`: number of at least 0 in Hz. Default: `8`. Swings per second.
- `insideBounds` (Stay inside the limits): true or false. Default: `false`. Keeps the shaken view inside the camera's bounds: at an edge it only swings inwards, it turns only where the turned view still fits, and where the view is as large as the bounds it does not shake. Off, shake may show up to `maxOffset` beyond them.
- `depthMetres` (Reference depth): number of at least 0.001 in m. Default: `10`. Reference depth in metres for perspective visual-angle shake when no rig target is active.
- `maxDolly`: number of at least 0 in m. Default: `0`. Maximum local Z dolly displacement in metres at trauma 1 on spatial cameras.
- `maxYaw`: angle in radians of at least 0. Default: `0`. Maximum local yaw angle in radians at trauma 1 on spatial cameras.
- `maxPitch`: angle in radians of at least 0. Default: `0`. Maximum local pitch angle in radians at trauma 1 on spatial cameras.

## Example

With the defaults:

```json
{
  "CameraShake": {}
}
```
