# ModelAnimation3D

Component of @takten/graphics3d.

Absolute playback controls for a Model3D. Both playheads may select the same clip.

## Fields

- `clip`: text. Default: `""`. Empty restores the authored pose.
- `mode`: one of `"clamp"` (Clamp to ends), `"loop"`. Default: `"loop"`.
- `speed`: number. Default: `1`.
- `seconds`: number in s. Default: `0`. Starting time, or the exact local time while held.
- `playing`: true or false. Default: `true`.

### Second clip

- `clip2` (Clip): text. Default: `""`. Optional second clip. Empty gives the first clip full weight.
- `mode2` (Mode): one of `"clamp"` (Clamp to ends), `"loop"`. Default: `"loop"`.
- `speed2` (Speed): number. Default: `1`.
- `seconds2` (Seconds): number in s. Default: `0`.
- `playing2` (Playing): true or false. Default: `true`.
- `weight`: number from 0 to 1. Default: `0`. Second clip's share in the blend, from zero to one.

## Example

From the preset Animated model (`graphics3d/animated-model`):

```json
{
  "Transform3D": {},
  "Model3D": {},
  "ModelAnimation3D": {}
}
```
