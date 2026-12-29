# FoliageBender3D

Component of @takten/graphics3d.

Displace nearby plants away from this actor's displayed position.

## Fields

- `radius`: number of at least 0.000001 in m. Default: `0.65`. Radius on the XZ plane.
- `strength`: number from 0 to 1. Default: `1`. Maximum fraction of the material's contact bend.

## Example

With the defaults:

```json
{
  "FoliageBender3D": {}
}
```
