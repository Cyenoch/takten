# Terrain3D

Component of @takten/graphics3d.

A tile of a named centered heightfield. The upper cell bounds are exclusive.

## Fields

- `source` (Heightfield): text. Default: `""`.
- `x` (Start X): integer of at least 0. Default: `0`.
- `z` (Start Z): integer of at least 0. Default: `0`.
- `endX` (End X (exclusive)): integer of at least 0. Default: `0`. Zero extends to the final column.
- `endZ` (End Z (exclusive)): integer of at least 0. Default: `0`. Zero extends to the final row.
- `stride` (Sampling stride): integer of at least 1. Default: `1`. Interior sampling stride in cells. Edges always retain every sample.
- `morphBand` (Terrain morph band): number from 0 to 1. Default: `0`. Fraction of each projected-error interval spent morphing. Zero keeps a fixed stride.
- `layer`: name from the project's `layer` list. Default: the one with index 0. Index in the project's render layers.
- `visible`: true or false. Default: `true`.

### Shadows

- `castShadow`: true or false. Default: `false`.
- `receiveShadow`: true or false. Default: `false`.

## Example

With the defaults:

```json
{
  "Terrain3D": {}
}
```
