# NavObstacle

Component of @takten/navigation.

Something in the way: a circle around its transform, or an outline in its local space (world space without a
transform). It has no effect on physics.

## Fields

- `floor`: integer from 0 to 65535. Default: `0`. Floor that this shape carves and on which agents avoid it.
- `radius`: number of at least 0 in px. Default: `0`. Only has an effect if `pointCount` is `0`. Of a circle: only without `points`.
- `points`: object with up to 16 items in the order of their keys, each: number in px. Default: empty. Edit in the source document. Outline of `pointCount` points, x and y in turn; 0 for a circle.
- `pointCount`: integer from 0 to 8. Default: `0`. Derived from `points`, one per 2 items. Edit the list to change it.
- `avoid` (Agents steer around it): true or false. Default: `true`. Agents with `NavAvoidance` steer around it, also while it moves.
- `carve` (Changes the map): true or false. Default: `false`. Cuts its shape out of the map, so paths lead around it. For things that rarely move.
- `area` (Navigation area): integer from 0 to 63. Default: `0`. Only has an effect if `carve` is `true`. With `carve`: the ground in its shape becomes this area instead, e.g. an expensive one for a danger to stay out of where there is another way. Nothing blocked opens. Where several overlap, the highest number counts.
- `vx` (Velocity X): number in px/s. Default: `0`. Only has an effect if `avoid` is `true`. Its velocity, which `avoid` takes into account. Set it when you move the entity.
- `vy` (Velocity Y): number in px/s. Default: `0`. Only has an effect if `avoid` is `true`.
- `layers`: names from the project's `navigation` list, separated by spaces. Default: index 0. Only has an effect if `avoid` is `true`.

## Example

From the preset Carving obstacle (`navigation/carving-obstacle`):

```json
{
  "Transform2D": {},
  "NavObstacle": {
    "carve": true,
    "points": {
      "a-x": -16,
      "a-y": -16,
      "b-x": 16,
      "b-y": -16,
      "c-x": 16,
      "c-y": 16,
      "d-x": -16,
      "d-y": 16
    }
  }
}
```
