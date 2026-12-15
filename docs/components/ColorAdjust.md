# ColorAdjust

Component of @takten/render.

## Fields

- `enabled`: true or false. Default: `true`.
- `order`: integer. Default: `30`.
- `minQuality` (Lowest quality): one of `"high"`, `"low"`, `"medium"`. Default: `"low"`. A `Quality`: below it the effect is skipped.
- `exposure`: number. Default: `0`. Stops: +1 doubles the light.
- `contrast`: number of at least 0. Default: `1`.
- `saturation`: number of at least 0. Default: `1`.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`. Multiplied with the picture.
- `tonemap` (Tone mapping): one of `"aces"`, `"agx"`, `"filmic"`, `"none"`, `"reinhard"`. Default: `"none"`. A `Tonemap`: brings brightness above 1 back into range instead of clipping it.
- `lut` (Color lookup table): path of a texture, or "" for none. Default: `""`. Texture handle of a colour table: n slices of n x n pixels side by side (256 x 16, 1024 x 32).
- `lutStrength` (Lookup table strength): number from 0 to 1. Default: `1`.

## Example

With the defaults:

```json
{
  "ColorAdjust": {}
}
```
