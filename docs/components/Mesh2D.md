# Mesh2D

Component of @takten/shapes.

Any triangles, from a "mesh" asset.

## Fields

- `texture`: path of a texture, or "" for none. Default: `""`. Handle from `assets.texture(path)`; 0 is plain colour.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `alpha`: number from 0 to 1. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `zIndex`: integer. Default: `0`.
- `visible`: true or false. Default: `true`.
- `mesh` (Mesh file): path of a mesh, or "" for none. Default: `""`. Handle from `Shapes.meshes`.
- `wrap` (Outside the texture): one of `"clamp"`, `"mirror"`, `"repeat"`. Default: `"clamp"`. A `TextureWrap`.
- `smooth` (Smooth edges): true or false. Default: `false`. Edges fade out over one pixel instead of being jagged. Where two shapes touch, the ground shows through a little.

## Example

From the preset Mesh (`shapes/mesh`):

```json
{
  "Transform2D": {},
  "Mesh2D": {}
}
```
