# Velocity3D

Component of @takten/physics3d.

Initial linear (m/s) and angular (rad/s) velocities. Physics publishes current values after a step.

## Fields

- `x` (Velocity X): number in m/s. Default: `0`. Edit in the source document.
- `y` (Velocity Y): number in m/s. Default: `0`. Edit in the source document.
- `z` (Velocity Z): number in m/s. Default: `0`. Edit in the source document.
- `wx` (Angular velocity X): number in rad/s. Default: `0`. Edit in the source document.
- `wy` (Angular velocity Y): number in rad/s. Default: `0`. Edit in the source document.
- `wz` (Angular velocity Z): number in rad/s. Default: `0`. Edit in the source document.
- `sleeping`: true or false. Default: `false`. System state. Read only.

## Example

From the preset Dynamic box 3D (`physics3d/dynamic-box`):

```json
{
  "Transform3D": {},
  "RigidBody3D": {},
  "Velocity3D": {},
  "Collider3D": {}
}
```
