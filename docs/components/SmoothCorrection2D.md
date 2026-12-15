# SmoothCorrection2D

Component of @takten/net.

When a rollback moves this entity, the picture slides to the new place instead of jumping there. Put it on the topmost
entity of what belongs together: everything below it (`ChildOf`) moves along. The simulation never sees it.

## Fields

- `speed` (Catch-up speed): number of at least 0 in px/s. Default: `90`. World units per second by which the picture catches up. Less is smoother, and longer in the wrong place.
- `turnSpeed` (Catch-up turn speed): number of at least 0 in rad/s. Default: `10`. Radians per second.
- `snapAbove` (Jump above): number of at least 0 in px. Default: `40`. A correction by more world units than this is shown at once.

## Example

With the defaults:

```json
{
  "SmoothCorrection2D": {}
}
```
