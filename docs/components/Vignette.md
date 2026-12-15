# Vignette

Component of @takten/render.

## Fields

- `enabled`: true or false. Default: `true`.
- `order`: integer. Default: `40`.
- `minQuality` (Lowest quality): one of `"high"`, `"low"`, `"medium"`. Default: `"low"`. A `Quality`: below it the effect is skipped.
- `strength`: number from 0 to 1. Default: `0.4`.
- `radius` (Starts at): number from 0 to 1. Default: `0.5`. Where it starts: 0 is the centre, 1 the corners.
- `color`: color as "#rrggbb". Default: `"#000000"`.

## Example

With the defaults:

```json
{
  "Vignette": {}
}
```
