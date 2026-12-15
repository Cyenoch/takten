# SkinnedMesh2D

Component of @takten/animation.

A mesh bent by bones. It is where its skeleton is; its own transform does not matter.

## Fields

- `texture`: path of a texture, or "" for none. Default: `""`. Handle from `assets.texture(path)`; 0 is plain colour.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `alpha`: number from 0 to 1. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `zIndex`: integer. Default: `0`.
- `visible`: true or false. Default: `true`.
- `skin`: path of a skin, or "" for none. Default: `""`. Handle from `Animations.skin`.
- `skeleton`: id of an entity, or null. Default: `null`. Entity above the bones; null is this entity. The mesh is in its space.

## Example

From the preset Skinned mesh (`animation/skinned-mesh`):

```json
{
  "Transform2D": {},
  "SkinnedMesh2D": {}
}
```
