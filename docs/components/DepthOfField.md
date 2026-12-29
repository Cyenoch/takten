# DepthOfField

Component of @takten/render.

Attach to a perspective Camera3D to blur objects nearer or farther than its focus plane.

## Fields

- `enabled`: true or false. Default: `true`.
- `minQuality` (Lowest quality): one of `"high"`, `"low"`, `"medium"`. Default: `"medium"`.
- `focusDistance`: number of at least 0.001 in m. Default: `5`. Metres along the camera's forward axis, beyond the lens focal length.
- `aperture` (Aperture (f-number)): number of at least 0.01. Default: `2.8`. F-number. A smaller value produces a shallower depth of field.
- `sensorHeight`: number of at least 0.001 in mm. Default: `24`. Millimetres across the vertical field of view.
- `maxBlurRadius`: number of at least 0 in px. Default: `8`. Limit in physical pixels of this view. Zero bypasses the effect.

## Example

With the defaults:

```json
{
  "DepthOfField": {}
}
```
