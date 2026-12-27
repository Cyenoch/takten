# Surface3D

Component of @takten/graphics3d.

Material for a primitive or a local replacement for one material slot on a model.

## Fields

- `slot` (Material slot): text. Default: `""`. Material selector on a model. Leave empty on a primitive.
- `kind`: one of `"basic"` (Unlit), `"physical"`, `"standard"`. Default: `"standard"`.
- `color`: color as "#rrggbb". Default: `"#ffffff"`. Base sRGB color multiplied with the texture.
- `texture`: path of a texture, or "" for none. Default: `""`. Base color image or named render target.
- `roughness`: number from 0 to 1. Default: `1`. Only has an effect if `kind` is `"standard"` or `"physical"`.
- `metalness`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"standard"` or `"physical"`.
- `normalMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"`.
- `emissive`: color as "#rrggbb". Default: `"#000000"`. Only has an effect if `kind` is `"standard"` or `"physical"`.
- `emissiveMap`: path of a texture, or "" for none. Default: `""`. Only has an effect if `kind` is `"standard"` or `"physical"`.
- `emissiveIntensity`: number of at least 0. Default: `1`. Only has an effect if `kind` is `"standard"` or `"physical"`.
- `clearcoat`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"physical"`.
- `clearcoatRoughness`: number from 0 to 1. Default: `0`. Only has an effect if `kind` is `"physical"`.
- `side`: one of `"back"`, `"double"`, `"front"`. Default: `"front"`.
- `alphaMode`: one of `"blend"`, `"mask"`, `"opaque"`. Default: `"opaque"`.
- `opacity`: number from 0 to 1. Default: `1`.
- `alphaCutoff`: number from 0 to 1. Default: `0.5`. Only has an effect if `alphaMode` is `"mask"`.
- `uvScaleX` (U scale): number. Default: `1`.
- `uvScaleY` (V scale): number. Default: `1`.
- `uvOffsetX` (U offset): number. Default: `0`.
- `uvOffsetY` (V offset): number. Default: `0`.
- `wrapU` (U wrapping): one of `"clamp"`, `"mirror"`, `"repeat"`. Default: `"clamp"`.
- `wrapV` (V wrapping): one of `"clamp"`, `"mirror"`, `"repeat"`. Default: `"clamp"`.
- `anisotropy` (Max anisotropy (0 = auto)): integer from 0 to 16. Default: `0`. Maximum anisotropy for trilinear maps. Zero follows the quality tier, one disables it.
- `blend` (Blend mode): one of `"add"`, `"erase"`, `"multiply"`, `"normal"`, `"screen"`, `"subtract"`. Default: `"normal"`. A BlendMode for blended fragments.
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
