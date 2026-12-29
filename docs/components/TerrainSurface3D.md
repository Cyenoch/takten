# TerrainSurface3D

Component of @takten/graphics3d.

Blend a repeating material stack over the painted base of a heightfield or a model slot.

## Fields

- `slot` (Material slot): text. Default: `""`. Original glTF material name. Leave empty on a Terrain3D tile.
- `layers`: path of a texture, or "" for none. Default: `""`. Packed detail layers from one linear *.layers.png texture.
- `tileSize`: number of at least 0.000001 in m. Default: `1.8`. Local metres covered by one repeat.
- `relief`: number of at least 0. Default: `0.45`. Strength of the tangent-space relief.
- `blendWidth`: number from 0.000001 to 1. Default: `0.35`. Width of the transition between layers of similar height.
- `strength`: number from 0 to 1. Default: `1`. Fraction of the detailed finish applied to the original paint.

## Example

With the defaults:

```json
{
  "TerrainSurface3D": {}
}
```
