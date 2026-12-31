# Bloom

Component of @takten/render.

Bright parts of the picture glow.

## Fields

- `enabled`: true or false. Default: `true`.
- `order`: integer. Default: `20`.
- `minQuality` (Lowest quality): one of `"high"`, `"low"`, `"medium"`. Default: `"low"`. A `Quality`: below it the effect is skipped.
- `threshold` (Brightness threshold): number of at least 0. Default: `0.8`. Brightness where the glow starts. Above 1 only lights and additive effects get there.
- `ldrThreshold` (LDR fallback threshold): number from -1 to 1. Default: `-1`. Alternate spatial threshold in [0, 1) when highlights clip. -1 skips the effect.
- `requireHdr`: true or false. Default: `false`. Fail preparation on a spatial profile that cannot retain highlights.
- `knee` (Threshold softness): number of at least 0. Default: `0.2`. Width of the soft transition around the threshold.
- `intensity`: number of at least 0. Default: `1.2`.
- `spread`: number from 0 to 1. Default: `0.6`. 0 keeps the glow close, 1 spreads it as wide as the quality tier allows.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`.

## Example

With the defaults:

```json
{
  "Bloom": {}
}
```
