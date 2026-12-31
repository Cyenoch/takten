# TerrainSurface3D

Component of @takten/graphics3d.

Blend repeating material layers over a painted heightfield or a model slot.

## Fields

- `slot` (Material slot): text. Default: `""`. Original glTF material name. Leave empty on a Terrain3D tile.
- `layers` (Material layers): path of a texture, or "" for none. Default: `""`. Linear *.layers.png stack. With albedoLayers, store normal XY, roughness and AO.
- `albedoLayers` (Albedo and height layers): path of a texture, or "" for none. Default: `""`. Matching linear RGB and height pages. Omit to use the project's managed four-layer finish.
- `splatMap` (Layer weights 1–4): path of a texture, or "" for none. Default: `""`. Straight *.srgba.png for pages 1–4. Each RGBA byte is a linear weight, including RGB at zero alpha.
- `splatMap2` (Layer weights 5–8): path of a texture, or "" for none. Default: `""`. Straight *.srgba.png with four independent linear weights for pages 5–8 on high quality.
- `tileSize`: number of at least 0.000001 in m. Default: `1.8`. Metres covered by one repeat.
- `relief`: number of at least 0. Default: `0.45`. Strength of the tangent-space relief.
- `blendWidth`: number from 0.000001 to 1. Default: `0.35`. Width of the transition between layers of similar height.
- `strength`: number from 0 to 1. Default: `1`. Fraction of the detailed finish applied to the original paint.
- `triplanarSlopeThreshold` (Cliff slope threshold): number from 0 to 1. Default: `0.35`. Start blending cliff projections at this value of 1 minus the normal's upward component.
- `triplanarSharpness` (Projection sharpness): number from 1 to 16. Default: `4`. Power applied to the absolute normal components when blending projections.
- `hexTiling`: true or false. Default: `false`. Replace regular repeats with three overlapping, independently rotated samples.
- `hexScale`: number of at least 0.000001. Default: `1`. Only has an effect if `hexTiling` is `true`. Repeats per unit of the original texture coordinates.
- `hexRotation`: number from 0 to 1. Default: `1`. Only has an effect if `hexTiling` is `true`. Maximum rotation as a fraction of a full turn.
- `hexContrast`: number from 1 to 16. Default: `2`. Only has an effect if `hexTiling` is `true`. Power applied to the three barycentric weights.
- `detailMap`: path of a texture, or "" for none. Default: `""`. Repeating sRGB micro-detail. A linear value of 0.5 preserves the base.
- `detailNormalMap`: path of a texture, or "" for none. Default: `""`. Repeating tangent-space micro-normal map.
- `detailScale`: number of at least 0.000001. Default: `4`. Detail repeats per base repeat.
- `detailFadeEnd` (Detail fade distance): number of at least 0.000001 in m. Default: `16`. View distance in metres at which micro-detail disappears.

## Example

With the defaults:

```json
{
  "TerrainSurface3D": {}
}
```
