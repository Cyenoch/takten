# Cutaway3D

Component of @takten/graphics3d.

Foreground fragments eligible for a view's cutaway focus.

## Fields

- `group` (Cutaway group): integer of at least 0. Default: `1`.
- `mode` (Cutaway mode): one of `"clip"`, `"dither"`, `"stencil"`. Default: `"dither"`.
- `feather` (Edge feathering): number from 0 to 1. Default: `0.1`.
- `minCoverage` (Minimum coverage): number from 0 to 1. Default: `0`.
- `shadow` (Shadow behavior): one of `"keep"` (Keep full shadow), `"match"` (Match cutaway). Default: `"keep"`.
- `fallback` (Without stencil support): one of `"dither"` (Use dithering), `"require"` (Require stencil). Default: `"require"`.

## Example

With the defaults:

```json
{
  "Cutaway3D": {}
}
```
