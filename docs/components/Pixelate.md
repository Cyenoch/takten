# Pixelate

Component of @takten/render.

Draws the camera's picture in blocks.

## Fields

- `enabled`: true or false. Default: `true`.
- `order`: integer. Default: `0`.
- `minQuality` (Lowest quality): one of `"high"`, `"low"`, `"medium"`. Default: `"low"`. A `Quality`: below it the effect is skipped.
- `size` (Pixel size): number of at least 1 in px. Default: `4`.

## Example

With the defaults:

```json
{
  "Pixelate": {}
}
```
