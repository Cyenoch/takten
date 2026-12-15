# DirectionalLight2D

Component of @takten/light2d.

Shines everywhere along the entity's local x axis: sun, moon.

## Fields

- `enabled`: true or false. Default: `true`.
- `color`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `energy`: number of at least 0. Default: `1`. Multiplies the colour. Where lights overlap they add up, see `LightExposure2D`.
- `blend`: one of `"add"`, `"mix"`, `"subtract"`. Default: `"add"`. A `LightBlend`.
- `layerMask`: names from the project's `layer` list, separated by spaces. Default: all. Bit `i` lights world layer `i`. Layers from 32 on are never lit.
- `height`: number from 0 to 1. Default: `0.5`. 0 grazes the picture, 1 shines straight down on it: the lower, the stronger is the relief of normal maps.

### Shadows

- `castShadows`: true or false. Default: `false`.
- `shadowMask`: names from the project's `light2d` list, separated by spaces. Default: all. Only has an effect if `castShadows` is `true`. Occluders cast shadows in this light when their `mask` shares a bit with it.
- `shadowStrength`: number from 0 to 1. Default: `1`. Only has an effect if `castShadows` is `true`. 0 is no shadow at all, 1 takes all of this light away.
- `shadowDistance`: number of at least 0 in px. Default: `400`. Only has an effect if `castShadows` is `true`. How far outside the view occluders still cast shadows into it, in world units.
- `shadowSoftness`: number of at least 0. Default: `0.05`. Only has an effect if `castShadows` is `true`. Width of the shadow's edge per world unit behind the occluder. 0 is hard.

## Example

From the preset Directional light (`light2d/directional-light`):

```json
{
  "Transform2D": {
    "rotation": 0.7853981633974483
  },
  "DirectionalLight2D": {
    "castShadows": true
  }
}
```
