# CameraTarget

Component of @takten/camera.

Kept in the picture by cameras whose `group` is the same.

## Fields

- `group` (Target group): integer of at least 0. Default: `1`.
- `weight`: number of at least 0. Default: `1`. How much it pulls the middle of the view towards itself; 0 only keeps it in the picture.
- `radius`: number of at least 0 in px. Default: `0`. World units around its position that stay in the picture too.

## Example

With the defaults:

```json
{
  "CameraTarget": {}
}
```
