# Inherit2D

Component of @takten/transform.

On a child that does not follow everything its parent does: a health bar that never turns, a foot that stays level
under a bent leg. What is off does not come from the parent; `Transform2D` then says it on its own.

## Fields

- `position` (Inherit position): true or false. Default: `true`.
- `rotation` (Inherit rotation): true or false. Default: `true`. Off: the rotation is that of `Transform2D` alone.
- `scale` (Inherit scale): true or false. Default: `true`. Off: neither the size nor the skew of what is above changes this entity, only its place.
- `within` (Always follows): id of an entity, or null. Default: `null`. An entity above this one that it follows in everything, e.g. the character around its bones. Null: the world.

## Example

With the defaults:

```json
{
  "Inherit2D": {}
}
```
