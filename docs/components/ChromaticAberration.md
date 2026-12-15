# ChromaticAberration

Component of @takten/render.

Splits the colours towards the edges of the picture.

## Fields

- `enabled`: true or false. Default: `true`.
- `order`: integer. Default: `10`.
- `minQuality` (Lowest quality): one of `"high"`, `"low"`, `"medium"`. Default: `"low"`. A `Quality`: below it the effect is skipped.
- `offset`: number in px. Default: `3`.

## Example

With the defaults:

```json
{
  "ChromaticAberration": {}
}
```
