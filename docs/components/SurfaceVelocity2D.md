# SurfaceVelocity2D

Component of @takten/physics2d.

Makes the surface of the collider on the same entity drag along what touches it, like a conveyor belt, without moving
itself. Bodies follow through friction, characters standing on it at once. On a dynamic body not every backend can do it;
those that cannot refuse it.

## Fields

- `vx` (Velocity X): number in px/s. Default: `0`. Units per second, turning with the collider. Only the part along the surface acts on bodies.
- `vy` (Velocity Y): number in px/s. Default: `0`.
- `angular` (Angular velocity): number in rad/s. Default: `0`. Radians per second about the entity's position: a turning wheel or disc.

## Example

From the preset Conveyor belt (`physics2d/conveyor-belt`):

```json
{
  "Transform2D": {},
  "Collider2D": {
    "halfWidth": 64
  },
  "SurfaceVelocity2D": {
    "vx": 60
  }
}
```
