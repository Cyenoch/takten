# ReflectionProbe3D

Component of @takten/graphics3d.

A local panorama centred on a displayed Transform3D. The transform's axes orient the capture.

## Fields

- `image` (Panorama): path of a texture, or "" for none. Default: `""`. Equirectangular texture with the room's incoming light.
- `shape`: one of `"box"`, `"sphere"`. Default: `"box"`.
- `halfExtentX`: number of at least 0.000001 in m. Default: `1`. Only has an effect if `shape` is `"box"`.
- `halfExtentY`: number of at least 0.000001 in m. Default: `1`. Only has an effect if `shape` is `"box"`.
- `halfExtentZ`: number of at least 0.000001 in m. Default: `1`. Only has an effect if `shape` is `"box"`.
- `radius`: number of at least 0.000001 in m. Default: `1`. Only has an effect if `shape` is `"sphere"`.
- `blendDistance`: number of at least 0 in m. Default: `0.25`. Fade from the boundary inward, in local metres. Zero selects a hard boundary.
- `boxProjection`: true or false. Default: `true`. Only has an effect if `shape` is `"box"`. Project reflected directions onto the walls of a box before sampling.
- `priority`: integer. Default: `0`.
- `intensity`: number of at least 0. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `enabled`: true or false. Default: `true`.

## Example

With the defaults:

```json
{
  "ReflectionProbe3D": {}
}
```
