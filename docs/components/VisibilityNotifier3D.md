# VisibilityNotifier3D

Component of @takten/camera.

Reports geometric frustum entry and exit for a 3D local box on each published spatial view.
Presentation only; independent of occlusion and gameplay sight.

## Fields

- `x` (Center X): number in m. Default: `0`. Local box centre in metres.
- `y` (Center Y): number in m. Default: `0`.
- `z` (Center Z): number in m. Default: `0`.
- `hx` (Half extent X): number of at least 0 in m. Default: `0.5`. Local box half-extents in metres.
- `hy` (Half extent Y): number of at least 0 in m. Default: `0.5`.
- `hz` (Half extent Z): number of at least 0 in m. Default: `0.5`.
- `mask` (Layer mask): names from the project's `layer` list, separated by spaces. Default: all. Layer bitmask matched against `Camera3D.layerMask`.

## Example

From the preset 3D visibility notifier (`camera/visibility-notifier-3d`):

```json
{
  "Transform3D": {},
  "VisibilityNotifier3D": {}
}
```
