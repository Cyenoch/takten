# Fog3D

Component of @takten/graphics3d.

Camera atmosphere. Density and height falloff are inverse meters.

## Fields

- `mode` (Fog mode): one of `"combined"` (Distance and height), `"distance"`, `"height"`. Default: `"distance"`.
- `color`: color as "#rrggbb". Default: `"#ffffff"`.
- `density`: number of at least 0. Default: `0`.
- `start` (Start distance): number of at least 0 in m. Default: `0`.
- `baseY` (Base height): number in m. Default: `0`.
- `falloff` (Height falloff): number of at least 0. Default: `0`.

## Example

With the defaults:

```json
{
  "Fog3D": {}
}
```
