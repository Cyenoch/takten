# Opening3D

Component of @takten/graphics3d.

A rectangular opening on a unit interior face. A null destination leads outside.

## Fields

- `from`: id of an entity, or null. Default: `null`.
- `to`: id of an entity, or null. Default: `null`.
- `face`: one of `"back"`, `"bottom"`, `"front"`, `"left"`, `"right"`, `"top"`. Default: `"left"`.
- `u`: number. Default: `0`. Coordinates on the two remaining axes in XYZ order, relative to the zone center.
- `v`: number. Default: `0`.
- `width`: number from 1e-9 to 1. Default: `1`.
- `height`: number from 1e-9 to 1. Default: `1`.

## Example

With the defaults:

```json
{
  "Opening3D": {}
}
```
