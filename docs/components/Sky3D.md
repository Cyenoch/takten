# Sky3D

Component of @takten/graphics3d.

Camera background. A physical sky follows the highest-priority visible directional light.

## Fields

- `mode`: one of `"image"`, `"physical"`. Default: `"image"`.
- `image` (Sky texture): path of a texture, or "" for none. Default: `""`. Only has an effect if `mode` is `"image"`.
- `yaw` (Yaw angle): angle in radians. Default: `0`. Only has an effect if `mode` is `"image"`.
- `intensity`: number of at least 0. Default: `1`.
- `turbidity`: number of at least 0. Default: `2`. Only has an effect if `mode` is `"physical"`. Aerosol density relative to clear air.
- `rayleigh`: number of at least 0. Default: `1`. Only has an effect if `mode` is `"physical"`. Molecular scattering relative to Earth's atmosphere.
- `mieCoefficient`: number of at least 0. Default: `0.005`. Only has an effect if `mode` is `"physical"`. Aerosol extinction per kilometre at the surface.
- `mieDirectionalG`: number from -0.99 to 0.99. Default: `0.8`. Only has an effect if `mode` is `"physical"`. Forward bias of the aerosol phase function.
- `ozone`: number of at least 0. Default: `1`. Only has an effect if `mode` is `"physical"`. Relative absorption from the ozone layer.
- `altitudeKm`: number from 0 to 99 in km. Default: `0`. Only has an effect if `mode` is `"physical"`. Ground elevation above sea level. The camera's world Y adds metres.
- `groundAlbedo`: number from 0 to 1. Default: `0.2`. Only has an effect if `mode` is `"physical"`.
- `aerialPerspective`: true or false. Default: `false`. Only has an effect if `mode` is `"physical"`. Apply atmospheric scattering to distant receivers.

## Example

With the defaults:

```json
{
  "Sky3D": {}
}
```
