# VisibilityRange3D

Component of @takten/graphics3d.

Presentation-only membership and detail policy. Distances and local deviation are in meters.

## Fields

- `chunk`: id of an entity, or null. Default: `null`. Group placements by a common presentation part. Null groups only this occurrence.
- `zone`: id of an entity, or null. Default: `null`. Interior volume containing the whole drawable. Straddlers stay visible.
- `near`: number of at least 0 in m. Default: `0`.
- `far`: number of at least 0 in m. Default: `0`. Zero disables the distance cutoff.
- `base`: path of a model3d, or "" for none. Default: `""`. Always-resident rigid alternative to Model3D.source.
- `minimumDistance`: number of at least 0 in m. Default: `0`.
- `deviation`: number of at least 0 in m. Default: `0`.
- `tolerance`: number of at least 1e-9 in px. Default: `1`. Maximum screen-space error in physical pixels.
- `hysteresis`: number from 0 to 0.99999994. Default: `0.1`.
- `residence`: integer of at least 0. Default: `0`. Successful refreshes before lowering detail.
- `shadowFar`: number of at least 0 in m. Default: `0`. Independent shadow reach. Zero disables the cutoff.

## Example

With the defaults:

```json
{
  "VisibilityRange3D": {}
}
```
