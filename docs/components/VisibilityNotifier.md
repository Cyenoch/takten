# VisibilityNotifier

Component of @takten/camera.

Reports when the entity enters or leaves the picture, through `Visibility`.

This is presentation: what is visible depends on the size of the window and on interpolation, which differ
between machines. Use it for sounds, effects and loading. A system must not depend on it; for gameplay such as
"asleep when far away", compare positions in the simulation.

## Fields

- `x` (Center X): number in px. Default: `0`. The area watched, in local units: its centre and size.
- `y` (Center Y): number in px. Default: `0`.
- `width`: number of at least 0 in px. Default: `32`.
- `height`: number of at least 0 in px. Default: `32`.

## Example

From the preset Visibility notifier (`camera/visibility-notifier`):

```json
{
  "Transform2D": {},
  "VisibilityNotifier": {}
}
```
