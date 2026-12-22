# Collider2D

Component of @takten/physics2d.

One shape, in world units relative to the entity's `Transform2D`. A scale moves the colliders of child entities but
never changes the size of a shape. Build the shape fields with `circle`, `box`, `capsule`, `polygon`, `segment` or
`chain`.

The collider belongs to the nearest entity with a `RigidBody2D`, itself or a `ChildOf` ancestor, so a body gets more
shapes from child entities. Without one it is static. Colliders of the same body ignore each other.

Two colliders interact when each one's `mask` contains the other's `layer`.

## Fields

- `shape`: one of `"box"`, `"capsule"`, `"chain"`, `"circle"`, `"loop"` (Closed chain), `"polygon"`, `"segment"`. Default: `"box"`.
- `radius`: number of at least 0 in px. Default: `8`. Only has an effect if `shape` is `"circle"` or `"capsule"` or `"segment"`. Circle, capsule and segment.
- `halfWidth`: number of at least 0 in px. Default: `8`. Only has an effect if `shape` is `"box"`. Box.
- `halfHeight`: number of at least 0 in px. Default: `8`. Only has an effect if `shape` is `"box"` or `"capsule"`. Box: half height. Capsule: half the length of its inner segment, which runs along local y.
- `vertexCount`: integer from 0 to 8. Default: `0`. Derived from `vertices`, one per 2 items. Edit the list to change it. Only has an effect if `shape` is `"polygon"` or `"segment"` or `"chain"` or `"loop"`. Polygon, segment, chain, loop: x0, y0, x1, y1, ... A polygon is convex and winds either way.
- `vertices`: object with up to 16 items in the order of their keys, each: number in px. Default: empty. Only has an effect if `shape` is `"polygon"` or `"segment"` or `"chain"` or `"loop"`. Edit in the source document.
- `offsetX`: number in px. Default: `0`.
- `offsetY`: number in px. Default: `0`.
- `friction`: number of at least 0. Default: `0.5`. Only has an effect if `isSensor` is `false`. Combined as the square root of the product.
- `restitution` (Bounciness): number of at least 0. Default: `0`. Only has an effect if `isSensor` is `false`. Combined as the larger of the two.
- `density`: number of at least 0. Default: `1`.
- `layer`: names from the project's `physics` list, separated by spaces. Default: index 0.
- `mask` (Collides with): names from the project's `physics` list, separated by spaces. Default: all.
- `isSensor` (Sensor): true or false. Default: `false`. Reports overlaps with non-sensor colliders and blocks nothing. At least one of the two must be a moving body.
- `oneWay`: true or false. Default: `false`. Solid only for what comes from its local up side (0, -1).
- `oneWayMargin`: number of at least 0 in px. Default: `0`. Only has an effect if `oneWay` is `true`. One-way: what is at most this far below the surface is still caught and lifted onto it.

## Example

From the preset Character body (`physics2d/character-body`):

```json
{
  "Transform2D": {},
  "Collider2D": {
    "shape": "capsule"
  },
  "RigidBody2D": {
    "type": "kinematic"
  },
  "Velocity2D": {},
  "CharacterController2D": {}
}
```
