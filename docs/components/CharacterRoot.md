# CharacterRoot

Component of @takten/animation.

Simulation root channels drive the parent character, or the same actor in 2D.

## Fields

- `space` (Motion space): one of `"planar"` (2D plane), `"spatial"` (3D space). Default: `"spatial"`.
- `blend` (Root motion blending): one of `"add"` (Add displacement), `"replacePlanar"` (Replace planar movement). Default: `"add"`.
- `body` (Driven character entity): id of an entity, or null. Default: `null`. System state. Read only.
- `feedbackStep` (Motion feedback step): integer of at least 0. Default: `0`. System state. Read only.
- `qx` (Rest rotation quaternion X): number. Default: `0`. System state. Read only.
- `qy` (Rest rotation quaternion Y): number. Default: `0`. System state. Read only.
- `qz` (Rest rotation quaternion Z): number. Default: `0`. System state. Read only.
- `qw` (Rest rotation quaternion W): number. Default: `1`. System state. Read only.

## Example

With the defaults:

```json
{
  "CharacterRoot": {}
}
```
