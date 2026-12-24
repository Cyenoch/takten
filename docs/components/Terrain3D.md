# Terrain3D

Component of @takten/graphics3d.

A tile of a named centered heightfield. The upper cell bounds are exclusive.

## Fields

- `source`: text. Default: `""`.
- `x`: integer of at least 0. Default: `0`.
- `z`: integer of at least 0. Default: `0`.
- `endX`: integer of at least 0. Default: `0`. Zero extends to the final column.
- `endZ`: integer of at least 0. Default: `0`. Zero extends to the final row.
- `stride`: integer of at least 1. Default: `1`. Interior sampling stride in cells. Edges always retain every sample.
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
