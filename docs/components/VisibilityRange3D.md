# VisibilityRange3D

Component of @takten/graphics3d.

Presentation-only membership and detail policy. Distances and local deviation are in meters.

## Fields

- `chunk` (Visibility group): id of an entity, or null. Default: `null`. Group placements by a common presentation part. Null groups only this occurrence.
- `occluder`: true or false. Default: `false`. Use solid triangles of this wall or building to hide covered batches on WebGL2.
- `zone` (Interior zone): id of an entity, or null. Default: `null`. Interior volume containing the whole drawable. Straddlers stay visible.
- `near` (Near distance): number of at least 0 in m. Default: `0`.
- `far` (Far distance): number of at least 0 in m. Default: `0`. Zero disables the distance cutoff.
- `base` (Base model): path of a model3d, or "" for none. Default: `""`. Always-resident rigid alternative to Model3D.source.
- `minimumDistance` (Minimum detail switch distance): number of at least 0 in m. Default: `0`.
- `deviation` (Maximum geometric deviation): number of at least 0 in m. Default: `0`.
- `tolerance` (Screen error tolerance): number of at least 1e-9 in px. Default: `1`. Maximum screen-space error in physical pixels.
- `hysteresis` (Switching hysteresis): number from 0 to 0.99999994. Default: `0.1`.
- `residence` (Refreshes before detail reduction): integer of at least 0. Default: `0`. Successful refreshes before lowering detail.
- `transition` (Detail transition): number from 0 to 1. Default: `0`. Fraction of the error or distance threshold used to cross-fade rigid opaque and masked levels.
- `shadowOnly` (Shadows only): true or false. Default: `false`. Exclude this drawable from camera color, depth and picking while keeping eligible shadows.
- `shadowFar` (Shadow distance): number of at least 0 in m. Default: `0`. Independent shadow reach. Zero disables the cutoff.
- `shadowFade` (Shadow fade length): number of at least 0 in m. Default: `0`. Length of the smooth fade ending at shadowFar, in meters. Zero cuts immediately.
- `shadowTolerance` (Shadow error tolerance): number of at least 0 in texels. Default: `0`. Maximum base deviation in shadow texels. Zero follows the color level.

## Example

With the defaults:

```json
{
  "VisibilityRange3D": {}
}
```
