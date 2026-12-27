# Opening3D

Component of @takten/graphics3d.

A rectangular opening on a unit interior face. A null destination leads outside.

## Fields

- `from` (Source zone): id of an entity, or null. Default: `null`.
- `to` (Destination zone): id of an entity, or null. Default: `null`.
- `face` (Boundary face): one of `"back"`, `"bottom"`, `"front"`, `"left"`, `"right"`, `"top"`. Default: `"left"`.
- `u` (Center U): number. Default: `0`. Coordinates on the two remaining axes in XYZ order, relative to the zone center.
- `v` (Center V): number. Default: `0`.
- `width`: number from 1e-9 to 1. Default: `1`.
- `height`: number from 1e-9 to 1. Default: `1`.
- `skyReach`: number of at least 0 in m. Default: `2.5`. Exterior sky falloff in meters from the rectangle. Zero disables transmission.

## Example

With the defaults:

```json
{
  "Opening3D": {}
}
```
