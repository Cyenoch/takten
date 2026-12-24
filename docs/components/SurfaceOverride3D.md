# SurfaceOverride3D

Component of @takten/graphics3d.

Modify selected fields of the inherited material without replacing its maps or alpha mode.

## Fields

- `slot` (Material slot): text. Default: `""`. Empty selects all material slots.
- `fields` (Override mask): integer from 0 to 63. Default: `0`. Bitwise union of SurfaceField values.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`.
- `opacity`: number from 0 to 1. Default: `1`.
- `roughness`: number from 0 to 1. Default: `1`.
- `metalness`: number from 0 to 1. Default: `0`.
- `emission` (Emission intensity): number of at least 0. Default: `1`.
- `cutoff` (Alpha cutoff): number from 0 to 1. Default: `0.5`.

## Example

With the defaults:

```json
{
  "SurfaceOverride3D": {}
}
```
