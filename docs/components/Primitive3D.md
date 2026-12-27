# Primitive3D

Component of @takten/graphics3d.

A unit solid or XY plane at the entity's Transform3D. Scale the transform to resize it.

## Fields

- `kind`: one of `"box"`, `"cylinder"`, `"plane"`, `"sphere"`. Default: `"box"`.
- `edgeShadow` (Silhouette shadow): true or false. Default: `false`. Darken the visible outer silhouette by up to two screen pixels.
- `layer`: name from the project's `layer` list. Default: the one with index 0. Index in the project's render layers.
- `visible`: true or false. Default: `true`.

### Shadows

- `castShadow`: true or false. Default: `false`.
- `receiveShadow`: true or false. Default: `false`.

## Example

From the preset Box (`graphics3d/box`):

```json
{
  "Transform3D": {},
  "Primitive3D": {
    "kind": "box"
  },
  "Surface3D": {}
}
```
