# PointLight2D

Component of @takten/light2d.

Shines from the entity's transform. The transform's scale is ignored; its rotation turns the cone and texture.

## Fields

- `enabled`: true or false. Default: `true`.
- `color`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `energy`: number of at least 0. Default: `1`. Multiplies the colour. Where lights overlap they add up, see `LightExposure2D`.
- `blend`: one of `"add"`, `"mix"`, `"subtract"`. Default: `"add"`. A `LightBlend`.
- `layerMask`: names from the project's `layer` list, separated by spaces. Default: all. Bit `i` lights world layer `i`. Layers from 32 on are never lit.
- `range`: number of at least 0 in px. Default: `200`. World units. Nothing is lit beyond it.
- `falloff`: number of at least 0. Default: `2`. See `pointAttenuation`: 0 is equally bright up to the range, 2 is natural, more is more concentrated.
- `cone` (Cone angle): angle in radians of at least 0. Default: `6.283185307179586`. Full angle of the cone in radians around the local x axis. From 2 pi on it shines all around.
- `coneSoftness`: number from 0 to 1. Default: `0.3`. Part of the cone that fades out, 0 is a hard edge.
- `texture`: path of a texture, or "" for none. Default: `""`. Texture handle multiplied with the light, stretched over twice the range. Use falloff 0 to see only the texture.
- `height`: number of at least 0 in px. Default: `40`. World units above the picture. The lower, the stronger is the relief of surfaces with a normal map.

### Shadows

- `castShadows`: true or false. Default: `false`.
- `shadowMask`: names from the project's `light2d` list, separated by spaces. Default: all. Only has an effect if `castShadows` is `true`. Occluders cast shadows in this light when their `mask` shares a bit with it.
- `shadowStrength`: number from 0 to 1. Default: `1`. Only has an effect if `castShadows` is `true`. 0 is no shadow at all, 1 takes all of this light away.
- `shadowSoftness`: number of at least 0 in px. Default: `6`. Only has an effect if `castShadows` is `true`. Radius of the lamp in world units: shadows get softer with distance from the occluder. 0 is hard.

## Example

From the preset Point light (`light2d/point-light`):

```json
{
  "Transform2D": {},
  "PointLight2D": {}
}
```
