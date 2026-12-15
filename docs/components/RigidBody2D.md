# RigidBody2D

Component of @takten/physics2d.

Makes an entity move under physics. Needs `Transform2D` and `Velocity2D` on the same entity. The body consists of the
`Collider2D` on the entity itself and those on its `ChildOf` descendants, except below another `RigidBody2D`, which is
a body of its own: it moves freely and not with its parent.

- static: never moves.
- kinematic: moves by its `Velocity2D`, pushes dynamic bodies, is pushed by nothing.
- dynamic: moved by gravity, forces and collisions.

## Fields

- `type`: one of `"dynamic"`, `"kinematic"`, `"static"`. Default: `"dynamic"`.
- `mass`: number of at least 0. Default: `0`. Only has an effect if `type` is `"dynamic"`. 0: collider density × area (1 for a body without a collider).
- `linearDamping`: number of at least 0. Default: `0`. Only has an effect if `type` is `"dynamic"`. Fraction of velocity lost per second, roughly: `v / (1 + damping * dt)` per step.
- `angularDamping`: number of at least 0. Default: `0`. Only has an effect if `type` is `"dynamic"`.
- `gravityScale`: number. Default: `1`. Only has an effect if `type` is `"dynamic"`.
- `fixedRotation`: true or false. Default: `false`. Only has an effect if `type` is `"dynamic"`.
- `bullet` (Bullet (no tunnelling)): true or false. Default: `false`. Only has an effect if `type` is `"dynamic"`. Every dynamic body is kept from tunnelling through static colliders. A bullet is also kept from tunnelling through kinematic and dynamic ones.
- `canSleep`: true or false. Default: `true`. Only has an effect if `type` is `"dynamic"`.
- `sleeping`: true or false. Default: `false`. Only has an effect if `type` is `"dynamic"`. Only systems write it. A dynamic body at rest stops being simulated, together with everything it touches, until something disturbs the group: a hit, an impulse, a write to its velocity or transform, or a change to what carries it. Physics sets and clears this; setting it yourself (with zero velocity) puts the body to sleep at once, e.g. in a level's start state.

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
