# Light3D

Component of @takten/graphics3d.

A light on one render layer. Directional, spot and rectangular lights emit along local −Z.

## Fields

- `kind`: one of `"ambient"`, `"directional"`, `"hemisphere"`, `"point"`, `"rectArea"` (Rectangular area light), `"spot"`. Default: `"ambient"`.
- `width`: number in m. Default: `1`. Only has an effect if `kind` is `"rectArea"`. Rectangular emitter width along local X, in metres.
- `height`: number in m. Default: `1`. Only has an effect if `kind` is `"rectArea"`. Rectangular emitter height along local Y, in metres.
- `groundColor`: color as "#rrggbb". Default: `"#444444"`. Only has an effect if `kind` is `"hemisphere"`.
- `priority`: integer. Default: `0`.
- `lowShadow` (Shadows on low quality): true or false. Default: `false`. Only has an effect if `kind` is `"directional"`. Allow a single 1024-square shadow map on low quality.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `color`: color as "#rrggbb". Default: `"#ffffff"`.
- `intensity`: number of at least 0. Default: `1`.
- `range`: number of at least 0 in m. Default: `0`. Only has an effect if `kind` is `"point"` or `"spot"`. Maximum distance in world units. Zero gives unlimited range.
- `angle`: angle in radians from 0 to 1.5707963267948966. Default: `1.0471975512`. Only has an effect if `kind` is `"spot"`. Outer half-angle of a spot light in radians.
- `penumbra`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"spot"`. Fraction of the cone that fades to its edge.

### Shadows

- `shadowBias` (Shadow depth bias): number. Default: `0`. Only has an effect if `castShadow` is `true`.
- `shadowNormalBias`: number of at least 0 in m. Default: `0`. Only has an effect if `castShadow` is `true`.
- `shadowMode` (Shadow filter): one of `"pcf"` (Fixed radius (PCF)), `"pcss"` (Contact hardening (PCSS)). Default: `"pcf"`. Only has an effect if `castShadow` is `true`. High quality can soften the shadow with increasing distance from the blocker.
- `lightSize` (Source radius (rad or m)): number of at least 0. Default: `0.01`. Only has an effect if `shadowMode` is `"pcss"`. PCSS source radius in metres for local lights or angular radius in radians for a directional light.
- `bakedShadow`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"directional"`. Sparse .layers.png depth field for fixed geometry under a directional light.
- `bakedTexelSize`: number of at least 0.000001 in m. Default: `0.16`. Only has an effect if `kind` is `"directional"`. World metres per horizontal sample in the projected field.
- `bakedHeightUnit` (Baked height step): number of at least 0.000001 in m. Default: `0.01`. Only has an effect if `kind` is `"directional"`. World metres per encoded height step.
- `castShadow`: true or false. Default: `false`. Only has an effect if `kind` is `"directional"` or `"spot"` or `"point"`. Optional local shadows start at medium for spots and high for points.
- `occlusion`: one of `"optional"`, `"required"`. Default: `"optional"`. Only has an effect if `kind` is `"point"` or `"spot"`. Required local lights need a finite range and suppress direct light without valid occlusion.
- `shadowCascades` (Shadow cascades (0 = quality tier)): integer from 0 to 4. Default: `0`. Only has an effect if `kind` is `"directional"`. Directional maps. Zero selects the quality tier, one uses the light's own volume.
- `shadowSplitLambda` (Logarithmic split weight): number from 0 to 1. Default: `0.75`. Only has an effect if `kind` is `"directional"`. Interpolate from uniform to logarithmic view-depth splits.
- `shadowCascadeBlend` (Cascade blend fraction): number from 0 to 1. Default: `0.1`. Only has an effect if `kind` is `"directional"`. Fraction of each slice that blends into the next one.
- `shadowCasterMargin` (Caster margin): number of at least 0 in m. Default: `40`. Only has an effect if `kind` is `"directional"`. World units to include toward the sun beyond each view slice.
- `shadowSize`: number of at least 0 in m. Default: `10`. Only has an effect if `kind` is `"directional"`. Side length of a single directional shadow volume. Must be positive when casting shadows.
- `shadowNear`: number of at least 0 in m. Default: `0.1`. Only has an effect if `castShadow` is `true`. Shadow maps require a value above zero and below shadowFar for a sun or range for a local light.
- `shadowFar`: number of at least 0 in m. Default: `100`. Only has an effect if `kind` is `"directional"`. Far plane of a single map or maximum cascade depth. Must exceed shadowNear when casting shadows.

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
