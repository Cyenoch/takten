# Interior3D

Component of @takten/graphics3d.

Interior of a transformed unit box. Only proven opaque walls can conceal it.

## Fields

- `left`: id of an entity, or null. Default: `null`. Six boundary parts in local axis order.
- `right`: id of an entity, or null. Default: `null`.
- `bottom`: id of an entity, or null. Default: `null`.
- `top`: id of an entity, or null. Default: `null`.
- `back`: id of an entity, or null. Default: `null`.
- `front`: id of an entity, or null. Default: `null`.
- `skyVisibility`: number from 0 to 1. Default: `1`. Fraction of ambient, hemisphere and environment light retained away from openings.

## Example

With the defaults:

```json
{
  "Interior3D": {}
}
```
