# Decal3D

Component of @takten/graphics3d.

A box projecting toward local −Z onto opaque receivers on selected layers.

## Fields

- `visible`: true or false. Default: `true`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `texture`: path of a texture, or "" for none. Default: `""`.
- `width`: number of at least 1e-9. Default: `1`.
- `height`: number of at least 1e-9. Default: `1`.
- `depth`: number of at least 1e-9. Default: `0.25`.
- `receiverMask`: names from the project's `layer` list, separated by spaces. Default: all. Bit i selects receiving render layer i.
- `normalCos`: number from -1 to 1. Default: `0.2`.
- `order`: integer. Default: `0`.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`.
- `opacity`: number from 0 to 1. Default: `1`.
- `blend`: one of `"add"`, `"erase"`, `"multiply"`, `"normal"`, `"screen"`, `"subtract"`. Default: `"normal"`.
- `alphaCutoff`: number from 0 to 1. Default: `0`.
- `normalMap`: path of a texture, or "" for none. Default: `""`.
- `fallback`: one of `"color"`, `"require"`. Default: `"require"`. Explicit permission to omit normals on a color-only receiver.
- `bias`: number. Default: `0`. Comparison tolerance in normalized depth units.

## Example

With the defaults:

```json
{
  "Decal3D": {}
}
```
