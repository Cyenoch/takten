# Environment3D

Component of @takten/graphics3d.

Attach to a Camera3D to select image-based lighting and output for that view.

## Fields

- `image`: path of a texture, or "" for none. Default: `""`. Equirectangular image for lighting and reflections.
- `intensity`: number of at least 0. Default: `1`.
- `exposure`: number of at least 0. Default: `1`.
- `toneMapping`: one of `"aces"` (ACES filmic), `"neutral"`. Default: `"neutral"`.
- `shadows`: true or false. Default: `true`.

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
