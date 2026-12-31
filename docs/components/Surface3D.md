# Surface3D

Component of @takten/graphics3d.

Material for a primitive or a local replacement for one material slot on a model.

## Fields

- `slot` (Material slot): text. Default: `""`. Material selector on a model. Leave empty on a primitive.
- `kind`: one of `"basic"` (Unlit), `"physical"`, `"standard"`, `"toon"`. Default: `"standard"`.
- `rampMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"toon"`. Optional horizontal sRGB diffuse ramp, from shade to light.
- `toonSteps`: integer from 2 to 255. Default: `3`. Only has an effect if `kind` is `"toon"`. Diffuse bands when no ramp is bound.
- `shadowTint`: color as "#rrggbb". Default: `"#394360"`. Only has an effect if `kind` is `"toon"`. sRGB tint of the unlit side and cast shadows.
- `specularStep`: number from 0 to 1. Default: `0.95`. Only has an effect if `kind` is `"toon"`. Cosine threshold of the direct specular band.
- `rimColor`: color as "#rrggbb". Default: `"#000000"`. Only has an effect if `kind` is `"toon"`. Fresnel rim in sRGB. Black disables the rim.
- `rimPower`: number of at least 0.000001. Default: `3`. Only has an effect if `kind` is `"toon"`. Larger powers narrow the rim.
- `hairAnisotropy`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"toon"`. Blend the specular band towards a strand highlight.
- `weatherMask`: number from 0 to 1. Default: `1`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Scale the camera's wetness and snow response. Zero protects this material.
- `color`: color as "#rrggbb". Default: `"#ffffff"`. Base sRGB color multiplied with the texture.
- `texture`: path of a texture, or "" for none. Default: `""`. Base color image or named render target.
- `roughness`: number from 0 to 1. Default: `1`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`.
- `roughnessMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Linear green channel multiplied by roughness.
- `metalness`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`.
- `metalnessMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Linear blue channel multiplied by metalness.
- `aoMap` (Ambient occlusion map): path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Linear red channel. Zero occludes ambient lighting.
- `aoMapIntensity` (Ambient occlusion strength): number from 0 to 1. Default: `1`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Ambient occlusion strength from zero to one.
- `lightMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Baked sRGB lighting. Uses the second UV set on models when present.
- `lightMapIntensity`: number of at least 0. Default: `1`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Nonnegative multiplier for the baked light.
- `normalMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`.
- `emissive`: color as "#rrggbb". Default: `"#000000"`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`.
- `emissiveMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`.
- `emissiveIntensity`: number of at least 0. Default: `1`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`.
- `clearcoat`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"physical"`.
- `clearcoatRoughness`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"physical"`.
- `transmission`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"physical"`. Fraction of incident light transmitted through a physical surface.
- `ior` (Index of refraction): number of at least 1. Default: `1.5`. Only has an effect if `kind` is `"physical"`. Index of refraction.
- `thickness`: number of at least 0 in m. Default: `0`. Only has an effect if `kind` is `"physical"`. Volume thickness in local units. Zero models a thin sheet.
- `attenuationColor`: color as "#rrggbb". Default: `"#ffffff"`. Only has an effect if `kind` is `"physical"`. sRGB color of white light after travelling one attenuation distance.
- `attenuationDistance`: number of at least 0 in m. Default: `0`. Only has an effect if `kind` is `"physical"`. World distance in meters. Zero means no absorption.
- `subsurfaceMode` (Subsurface scattering): one of `"none"`, `"separable"`, `"thin"`. Default: `"none"`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Thin transmits backlight. Separable diffuses opaque surfaces on high quality and uses thin elsewhere.
- `subsurfaceColor`: color as "#rrggbb". Default: `"#ff6644"`. Only has an effect if `subsurfaceMode` is `"thin"` or `"separable"`. sRGB tint of transmitted light or per-channel scattering weight.
- `subsurfaceRadius`: number of at least 0.000001 in m. Default: `0.015`. Only has an effect if `subsurfaceMode` is `"separable"`. Diffusion radius in metres for separable scattering.
- `thicknessMap` (Scattering thickness): path of a texture, or "" for none. Default: `""`. Only has an effect if `subsurfaceMode` is `"thin"` or `"separable"`. Linear red channel. White blocks scattering and black allows the full profile.
- `side`: one of `"back"`, `"double"`, `"front"`. Default: `"front"`.
- `alphaMode`: one of `"blend"`, `"hash"` (Hashed coverage), `"mask"`, `"opaque"`. Default: `"opaque"`. Hash uses object-space stochastic coverage and writes depth, including for intersecting cutouts.
- `opacity`: number from 0 to 1. Default: `1`.
- `alphaCutoff`: number from 0 to 1. Default: `0.5`. Only has an effect if `alphaMode` is `"mask"`.
- `uvScaleX` (U scale): number. Default: `1`.
- `uvScaleY` (V scale): number. Default: `1`.
- `uvOffsetX` (U offset): number. Default: `0`.
- `uvOffsetY` (V offset): number. Default: `0`.
- `wrapU` (U wrapping): one of `"clamp"`, `"mirror"`, `"repeat"`. Default: `"clamp"`.
- `wrapV` (V wrapping): one of `"clamp"`, `"mirror"`, `"repeat"`. Default: `"clamp"`.
- `anisotropy` (Max anisotropy (0 = auto)): integer from 0 to 16. Default: `0`. Maximum anisotropy for trilinear maps. Zero follows the quality tier, one disables it.
- `deblock` (Smooth ASTC seams): true or false. Default: `false`. Smooth internal block seams on large-block ASTC color textures at medium or high quality.
- `hexTiling`: true or false. Default: `false`. Replace regular repeats with three overlapping, independently rotated samples.
- `hexScale`: number of at least 0.000001. Default: `1`. Only has an effect if `hexTiling` is `true`. Repeats per unit of the original texture coordinates.
- `hexRotation`: number from 0 to 1. Default: `1`. Only has an effect if `hexTiling` is `true`. Maximum rotation as a fraction of a full turn.
- `hexContrast`: number from 1 to 16. Default: `2`. Only has an effect if `hexTiling` is `true`. Power applied to the three barycentric weights.
- `detailMap`: path of a texture, or "" for none. Default: `""`. Repeating sRGB micro-detail. A linear value of 0.5 preserves the base.
- `detailNormalMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Repeating tangent-space micro-normal map.
- `detailScale`: number of at least 0.000001. Default: `4`. Detail repeats per base repeat.
- `detailFadeEnd` (Detail fade distance): number of at least 0.000001 in m. Default: `16`. View distance in metres at which micro-detail disappears.
- `heightMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Linear red channel. White is the top of the relief.
- `parallaxScale`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Relief depth in texture coordinates. Zero disables parallax.
- `parallaxSteps`: integer from 1 to 24. Default: `16`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Maximum linear steps before hit refinement, capped by the quality tier.
- `parallaxSelfShadow`: true or false. Default: `false`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Occlude the primary directional light with the same relief.
- `terrainBlendRange` (Terrain blend height): number of at least 0 in m. Default: `0`. Only has an effect if `kind` is `"standard"` or `"physical"` or `"toon"`. Blend the foot of a prop into the underlying terrain over this height in metres.
- `blend` (Blend mode): one of `"add"`, `"erase"`, `"multiply"`, `"normal"`, `"screen"`, `"subtract"`. Default: `"normal"`. A BlendMode for blended fragments.
- `ordered` (Always sort back to front): true or false. Default: `false`. Only has an effect if `alphaMode` is `"blend"`. Keep this material back-to-front even on a weighted transparency camera.
- `sourceAlpha`: one of `"premultiplied"`, `"straight"`. Default: `"straight"`.
- `polygonOffsetFactor`: number. Default: `0`.
- `polygonOffsetUnits`: number. Default: `0`.
- `shader`: integer of at least 0. Default: `0`. Managed program identity from surfaceHandle.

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
