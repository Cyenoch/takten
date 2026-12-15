# Area2D

Component of @takten/physics2d.

Changes gravity and damping for the dynamic bodies that overlap the sensor collider on the same entity. The areas of a
body are gone through from the highest priority down (at the same priority by entity slot), then come the gravity
of `Physics2DSettings` and no damping. The body's `gravityScale` and its own damping are applied to the result.

## Fields

- `priority`: integer. Default: `0`.
- `gravityMode`: one of `"combine"`, `"combine-replace"` (Combine, ignore lower), `"off"`, `"replace"` (Replace all), `"replace-combine"` (Replace, combine lower). Default: `"off"`. One of `AreaMode`, as are the two below.
- `gravityX`: number in px/s². Default: `0`. Only has an effect if `toPoint` is `false`. Units per second², turning with the area.
- `gravityY`: number in px/s². Default: `0`. Only has an effect if `toPoint` is `false`.
- `toPoint`: true or false. Default: `false`. Only has an effect if `gravityMode` is `"combine"` or `"combine-replace"` or `"replace"` or `"replace-combine"`. Pulls towards a point instead, by `pull` units per second²; a negative `pull` pushes away.
- `pointX`: number in px. Default: `0`. Only has an effect if `toPoint` is `true`.
- `pointY`: number in px. Default: `0`. Only has an effect if `toPoint` is `true`.
- `pull`: number in px/s². Default: `0`. Only has an effect if `toPoint` is `true`.
- `unitDistance` (Distance of full pull): number of at least 0 in px. Default: `0`. Only has an effect if `toPoint` is `true`. Distance from the point at which the pull is `pull`; it falls with the square of the distance. 0: the same everywhere.
- `linearMode` (Linear damping mode): one of `"combine"`, `"combine-replace"` (Combine, ignore lower), `"off"`, `"replace"` (Replace all), `"replace-combine"` (Replace, combine lower). Default: `"off"`.
- `linearDamping`: number of at least 0. Default: `0`. Only has an effect if `linearMode` is `"combine"` or `"combine-replace"` or `"replace"` or `"replace-combine"`.
- `angularMode` (Angular damping mode): one of `"combine"`, `"combine-replace"` (Combine, ignore lower), `"off"`, `"replace"` (Replace all), `"replace-combine"` (Replace, combine lower). Default: `"off"`.
- `angularDamping`: number of at least 0. Default: `0`. Only has an effect if `angularMode` is `"combine"` or `"combine-replace"` or `"replace"` or `"replace-combine"`.

## Example

From the preset Gravity area (`physics2d/gravity-area`):

```json
{
  "Transform2D": {},
  "Collider2D": {
    "halfWidth": 64,
    "halfHeight": 64,
    "isSensor": true
  },
  "Area2D": {
    "gravityMode": "replace",
    "gravityY": -300
  }
}
```
