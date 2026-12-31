# Environment3D

Component of @takten/graphics3d.

Attach to a Camera3D to select image-based lighting and output for that view.

## Fields

- `sourceMode`: one of `"image"`, `"sky"`. Default: `"image"`. Light this camera from its own sky or a separate panorama.
- `skyRefreshAngle`: angle in radians from 0 to 3.141592653589793. Default: `0.017453292519943295`. Only has an effect if `sourceMode` is `"sky"`. Minimum change in the solar direction, in radians, before refreshing physical sky reflections.
- `image`: path of a texture, or "" for none. Default: `""`. Only has an effect if `sourceMode` is `"image"`. Equirectangular image for lighting and reflections.
- `intensity`: number of at least 0. Default: `1`.
- `exposure`: number of at least 0. Default: `1`.
- `toneMapping`: one of `"aces"` (ACES filmic), `"agx"`, `"linear"`, `"neutral"` (Khronos PBR Neutral). Default: `"neutral"`. Khronos PBR Neutral, AgX or ACES filmic. Choose linear for exposure alone or a ColorAdjust curve.
- `shadows`: true or false. Default: `true`.
- `shadowCache` (Cache stationary shadows): true or false. Default: `true`. Reuse unchanged depth for stationary shadow casters. Disable to redraw every pass.
- `localLights` (Local lighting): one of `"auto"`, `"clustered"`, `"direct"` (All lights (reference)). Default: `"auto"`. Auto uses the compact tier budget. Direct evaluates the expanded light list without binning.
- `aoStrength`: number from 0 to 1. Default: `0`. Screen-space occlusion of indirect diffuse and specular light, from 0 (off) to 1.
- `aoRadius`: number of at least 0.001 in m. Default: `0.75`. World-space search radius for indirect occlusion.

## Example

From the preset Environment camera (`graphics3d/environment-camera`):

```json
{
  "Transform3D": {
    "z": 5
  },
  "Camera3D": {},
  "Environment3D": {}
}
```
