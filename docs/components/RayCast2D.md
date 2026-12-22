# RayCast2D

Component of @takten/physics2d.

Casts a ray in every step, right after physics has moved the bodies, and keeps the first hit. Needs a `Transform2D`; as
a child of a body it moves with it. The entities of a result can be destroyed later on: check `world.isAlive`.

## Fields

- `enabled`: true or false. Default: `true`. While false the result stays as it is.
- `targetX` (End X): number in px. Default: `0`. End of the cast, relative to the entity, whose position is the start. It turns with the entity.
- `targetY` (End Y): number in px. Default: `0`.
- `layers`: names from the project's `physics` list, separated by spaces. Default: all. Only colliders whose `layer` shares a bit with this.
- `sensors` (Hit sensors): true or false. Default: `false`. Also hit sensors.
- `hitOwnBody`: true or false. Default: `false`. Also hit the body that the entity belongs to.
- `hit`: true or false. Default: `false`. System state. Read only.
- `entity` (Hit entity): id of an entity, or null. Default: `null`. System state. Read only. The collider and its body.
- `body` (Hit body): id of an entity, or null. Default: `null`. System state. Read only.
- `tag` (Hit ground tag): integer from 0 to 255. Default: `0`. System state. Read only. Of static ground, whose owner is the entity.
- `x` (Hit X): number in px. Default: `0`. System state. Read only.
- `y` (Hit Y): number in px. Default: `0`. System state. Read only.
- `nx` (Hit normal X): number. Default: `0`. System state. Read only.
- `ny` (Hit normal Y): number. Default: `0`. System state. Read only.
- `fraction` (Hit fraction): number. Default: `1`. System state. Read only. How far along the ray, 1 without a hit.

## Example

From the preset Ray cast (`physics2d/ray-cast`):

```json
{
  "Transform2D": {},
  "RayCast2D": {
    "targetY": 64
  }
}
```
