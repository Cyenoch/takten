# WeatherSurface3D

Component of @takten/graphics3d.

Wet or cover lit opaque surfaces in one Camera3D, including terrain.

## Fields

- `wetness`: number from 0 to 1. Default: `0`.
- `rainRipples`: number from 0 to 1. Default: `0`. Strength of moving raindrop rings on upward-facing water films.
- `snow`: number from 0 to 1. Default: `0`.
- `snowColor`: color as "#rrggbb". Default: `"#f0f5ff"`. Settled snow or dust color in sRGB.
- `snowSlopeStart`: number from 0 to 1. Default: `0.55`. World-up normal component where cover begins.
- `snowSlopeEnd`: number from 0 to 1. Default: `0.8`. World-up normal component where cover reaches full strength.
- `puddleNoiseScale`: number of at least 0.000001. Default: `0.25`. Puddle pattern frequency in inverse metres.

## Example

With the defaults:

```json
{
  "WeatherSurface3D": {}
}
```
