# ShapeCast2D

Component of @takten/physics2d.

Like `RayCast2D` for a convex shape, which it sweeps to the target without turning it. Build the shape fields with
`circle`, `box`, `capsule`, `polygon` or `segment`. A target of (0, 0) does not find what already overlaps: use a
sensor for that.

## Fields

- `enabled`: true or false. Default: `true`. While false the result stays as it is.
- `targetX` (End X): number in px. Default: `0`. End of the cast, relative to the entity, whose position is the start. It turns with the entity.
- `targetY` (End Y): number in px. Default: `0`.
- `layers`: names from the project's `physics` list, separated by spaces. Default: all. Only colliders whose `layer` shares a bit with this.
- `sensors` (Hit sensors): true or false. Default: `false`. Also hit sensors.
- `hitOwnBody`: true or false. Default: `false`. Also hit the body that the entity belongs to.
- `shape`: one of `"box"`, `"capsule"`, `"circle"`, `"polygon"`, `"segment"`. Default: `"circle"`.
- `radius`: number of at least 0 in px. Default: `8`. Only has an effect if `shape` is `"circle"` or `"capsule"` or `"segment"`.
- `halfWidth`: number of at least 0 in px. Default: `8`. Only has an effect if `shape` is `"box"`.
- `halfHeight`: number of at least 0 in px. Default: `8`. Only has an effect if `shape` is `"box"` or `"capsule"`.
- `vertexCount`: integer from 0 to 8. Default: `0`. Derived from `vertices`, one per 2 items. Edit the list to change it. Only has an effect if `shape` is `"polygon"` or `"segment"`.
- `vertices`: object with up to 16 items in the order of their keys, each: number in px. Default: empty. Only has an effect if `shape` is `"polygon"` or `"segment"`. Edit in the source document.
- `margin`: number of at least 0 in px. Default: `0`. Distance to keep from what it hits.
- `fraction` (Hit fraction): number. Default: `1`. System state. Read only. How far the shape can go before the first hit, 1 without one.
- `hits` (Hit count): integer from 0 to 255. Default: `0`. System state. Read only. Number of colliders hit, at most `MAX_CAST_HITS`; the arrays below hold that many, the nearest first.
- `entities` (Hit entities): object with up to 8 items in the order of their keys, each: id of an entity, or null. Default: empty. System state. Read only.
- `bodies` (Hit bodies): object with up to 8 items in the order of their keys, each: id of an entity, or null. Default: empty. System state. Read only.
- `tags` (Hit ground tags): object with up to 8 items in the order of their keys, each: integer from 0 to 255. Default: empty. System state. Read only.
- `x` (Hit X): object with up to 8 items in the order of their keys, each: number in px. Default: empty. System state. Read only.
- `y` (Hit Y): object with up to 8 items in the order of their keys, each: number in px. Default: empty. System state. Read only.
- `nx` (Hit normal X): object with up to 8 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `ny` (Hit normal Y): object with up to 8 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `fractions` (Hit fractions): object with up to 8 items in the order of their keys, each: number. Default: empty. System state. Read only.

## Example

From the preset Shape cast (`physics2d/shape-cast`):

```json
{
  "Transform2D": {},
  "ShapeCast2D": {
    "targetY": 64
  }
}
```
