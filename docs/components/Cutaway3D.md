# Cutaway3D

Component of @takten/graphics3d.

Foreground fragments eligible for a view's cutaway focus.

## Fields

- `group`: integer of at least 0. Default: `1`.
- `mode`: one of `"clip"`, `"dither"`, `"stencil"`. Default: `"dither"`.
- `feather`: number from 0 to 1. Default: `0.1`.
- `minCoverage`: number from 0 to 1. Default: `0`.
- `shadow`: one of `"keep"`, `"match"`. Default: `"keep"`.
- `fallback`: one of `"dither"`, `"require"`. Default: `"require"`.

## Example

With the defaults:

```json
{
  "Cutaway3D": {}
}
```
