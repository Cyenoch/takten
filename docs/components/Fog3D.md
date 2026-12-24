# Fog3D

Component of @takten/graphics3d.

Camera atmosphere. Density and height falloff are inverse meters.

## Fields

- `mode`: one of `"combined"`, `"distance"`, `"height"`. Default: `"distance"`.
- `color`: color as "#rrggbb". Default: `"#ffffff"`.
- `density`: number of at least 0. Default: `0`.
- `start`: number of at least 0 in m. Default: `0`.
- `baseY`: number in m. Default: `0`.
- `falloff`: number of at least 0. Default: `0`.

## Example

With the defaults:

```json
{
  "Fog3D": {}
}
```
