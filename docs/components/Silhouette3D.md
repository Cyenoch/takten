# Silhouette3D

Component of @takten/graphics3d.

Tint the occluded portions of this model or primitive once per pixel.

## Fields

- `color`: color as "#rrggbb". Default: `"#48ceff"`. Occluded fill in sRGB.
- `opacity`: number from 0 to 1. Default: `0.55`. Zero disables the X-ray pass for this drawable.

## Example

With the defaults:

```json
{
  "Silhouette3D": {}
}
```
