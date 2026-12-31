# Camera3D

Component of @takten/camera.

Looks down the local −Z axis of a rigid Transform3D, with +Y up.

## Fields

- `active`: true or false. Default: `true`.
- `order` (Drawing order): integer. Default: `0`. Cameras draw in ascending order, then entity slot.
- `projection`: one of `"orthographic"`, `"perspective"`. Default: `"perspective"`.
- `transparency`: one of `"sorted"` (Back to front), `"wboit"` (Weighted blending). Default: `"sorted"`. Weighted blending for overlapping translucent surfaces on capable devices.
- `occlusionCulling`: one of `"auto"` (Automatic), `"off"`. Default: `"off"`. Test opaque batches against current-view depth. WebGPU uses medium and high quality.
- `fovY` (Vertical field of view): angle in radians from 0 to 3.141592653589793. Default: `1.0471975511965976`. Only has an effect if `projection` is `"perspective"`. Vertical perspective field of view in radians, strictly between zero and π.
- `height` (Vertical span): number of at least 0 in m. Default: `10`. Only has an effect if `projection` is `"orthographic"`. Full vertical span in world units for orthographic projection.
- `near` (Near plane): number of at least 0 in m. Default: `0.1`. Positive forward depth of the near clip plane.
- `far` (Far plane): number of at least 0 in m. Default: `1000`. Forward depth of the far clip plane, greater than near.
- `clearColor` (Background color): color as "#rrggbb". Default: `"#000000"`. 0xRRGGBB.
- `layerMask` (Layers shown): names from the project's `layer` list, separated by spaces. Default: all. Bit i shows world layer i. Layers from 32 on are always visible.

### Viewport

- `viewportX`: number from 0 to 1. Default: `0`. Fractions of the canvas or texture size.
- `viewportY`: number from 0 to 1. Default: `0`.
- `viewportWidth`: number from 0.001 to 1. Default: `1`.
- `viewportHeight`: number from 0.001 to 1. Default: `1`.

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
