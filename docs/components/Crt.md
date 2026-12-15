# Crt

Component of @takten/render.

Curved glass, scan lines and a shadow mask.

## Fields

- `enabled`: true or false. Default: `true`.
- `order`: integer. Default: `50`.
- `minQuality` (Lowest quality): one of `"high"`, `"low"`, `"medium"`. Default: `"low"`. A `Quality`: below it the effect is skipped.
- `curvature`: number of at least 0. Default: `0.08`.
- `scanlines` (Scan line strength): number from 0 to 1. Default: `0.25`.
- `lineSize` (Scan line spacing): number of at least 1 in px. Default: `3`. Logical pixels per scan line.
- `mask` (Phosphor mask strength): number from 0 to 1. Default: `0.15`.

## Example

With the defaults:

```json
{
  "Crt": {}
}
```
