# PlanarReflection3D

Component of @takten/graphics3d.

Mirror the scene across a Primitive3D plane, optionally on the same plane as Water3D.

## Fields

- `resolutionScale`: number from 0.25 to 1. Default: `0.5`. Fraction of the view width and height.
- `clipBias` (Clip offset): number of at least 0 in m. Default: `0.01`. Offset the clip plane towards the eye to exclude geometry at the surface, in metres.
- `layerMask` (Reflected layers): names from the project's `layer` list, separated by spaces. Default: all. Reflected objects must also be visible to the source camera's layers.
- `blur` (Reflection blur): number from 0 to 1. Default: `0`. Fraction of the reflection's mip range.
- `maxDistance` (Maximum distance): number of at least 0 in m. Default: `0`. Skip the capture beyond this distance from the receiver centre. Zero has no limit.
- `priority`: integer. Default: `0`. Higher priority wins when several mirrors share a view.

## Example

With the defaults:

```json
{
  "PlanarReflection3D": {}
}
```
