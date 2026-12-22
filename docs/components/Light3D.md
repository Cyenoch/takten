# Light3D

Component of @takten/graphics3d.

A light on one render layer. Directional and spot lights point along local −Z.

## Fields

- `kind`: one of `"ambient"`, `"directional"`, `"point"`, `"spot"`. Default: `"ambient"`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `color`: color as "#rrggbb". Default: `"#ffffff"`.
- `intensity`: number of at least 0. Default: `1`.
- `range`: number of at least 0 in m. Default: `0`. Only has an effect if `kind` is `"point"` or `"spot"`. Maximum distance in world units. Zero gives unlimited range.
- `angle`: angle in radians from 0 to 1.5707963267948966. Default: `1.0471975512`. Only has an effect if `kind` is `"spot"`. Outer half-angle of a spot light in radians.
- `penumbra`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"spot"`. Fraction of the cone that fades to its edge.

### Shadows

- `castShadow`: true or false. Default: `false`. Only has an effect if `kind` is `"directional"`.
- `shadowSize`: number of at least 0 in m. Default: `10`. Only has an effect if `castShadow` is `true`. Side length of the directional light's square shadow volume.
- `shadowNear`: number of at least 0 in m. Default: `0.1`. Only has an effect if `castShadow` is `true`.
- `shadowFar`: number of at least 0 in m. Default: `100`. Only has an effect if `castShadow` is `true`.

## Example

From the preset Ambient light (`graphics3d/ambient-light`):

```json
{
  "Transform3D": {},
  "Light3D": {
    "kind": "ambient"
  }
}
```
