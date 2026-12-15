# Camera2D

Component of @takten/camera.

Looks at its entity's `Transform2D` position (the transform's rotation and scale are ignored).

## Fields

- `active`: true or false. Default: `true`.
- `order` (Drawing order): integer. Default: `0`. Cameras draw in ascending order; the lowest is the main one, used by `render.screenToWorld`.
- `zoom`: number of at least 0.001. Default: `1`.
- `viewHeight`: number of at least 0 in px. Default: `0`. World units that fit the viewport's height at zoom 1 (under `FovMode.Height`), or at `refAspect` (under `FovMode.MinSpan` / `FovMode.EqualArea`). 0: one world unit is one logical pixel.
- `fovMode`: one of `"equal-area"`, `"height"`, `"min-span"`. Default: `"height"`. A `FovMode`: `0` keeps `viewHeight`, `1` fits `viewHeight` and `viewHeight * refAspect`, `2` preserves visible area.
- `refAspect` (Reference aspect): number of at least 0.001. Default: `1.7777777777777777`. Only has an effect if `fovMode` is `"min-span"` or `"equal-area"`. Reference width-to-height ratio used by `FovMode.MinSpan` and `FovMode.EqualArea`.
- `minVisibleWorldSpan`: number of at least 0 in px. Default: `0`. Minimum world units visible across the shorter viewport axis; 0 disables clamping.
- `pixelSize`: number of at least 0 in px. Default: `0`. For pixel art: world units per pixel of the picture, usually 1. The world is drawn with pixels of that size and scaled up, so that all of them are equally large at any zoom, also turned and between whole positions. World layers with `fullResolution` are drawn sharp on top. 0 is off.
- `pixelSnap` (Snap to pixels): true or false. Default: `false`. With a `pixelSize`: off, the view moves smoothly and things in it go from pixel to pixel, which shows on a target it follows closely. On, the view goes from pixel to pixel too, and such a target stands still in the picture.
- `rotation`: angle in radians. Default: `0`. Radians.
- `clearColor` (Background color): color as "#rrggbb". Default: `"#000000"`. 0xRRGGBB.
- `layerMask` (Layers shown): names from the project's `layer` list, separated by spaces. Default: all. Bit `i` shows world layer `i`; layers from 32 on are always shown.

### Viewport

- `viewportX`: number from 0 to 1. Default: `0`. Part of the canvas it draws to, as fractions of the canvas size.
- `viewportY`: number from 0 to 1. Default: `0`.
- `viewportWidth`: number from 0.001 to 1. Default: `1`.
- `viewportHeight`: number from 0.001 to 1. Default: `1`.

### Follow

- `follow`: id of an entity, or null. Default: `null`. Moves towards this entity every step; nothing happens while it is null or has no `Transform2D`.
- `smoothing` (Follow delay): number of at least 0 in s. Default: `0`. Seconds the camera lags behind a target moving at constant speed; 0 sticks to it.
- `deadZoneX`: number of at least 0 in px. Default: `0`. World units the target may be away from the centre, to each side, before the camera moves; then it only makes up the rest.
- `deadZoneY`: number of at least 0 in px. Default: `0`.
- `lookahead`: number of at least 0 in s. Default: `0`. Seconds ahead of a followed target that the view looks, at the target's speed smoothed over 0.3 s. Presentation only, like everything below that the simulation does not need.
- `lookaheadLimit`: number from 0 to 1. Default: `0.12`. The furthest the view looks ahead, as a part of the height it shows.
- `offsetX`: number in px. Default: `0`. World units from what the camera looks at to the middle of the view, e.g. towards where the player aims.
- `offsetY`: number in px. Default: `0`.
- `zoomSmoothing` (Zoom delay): number of at least 0 in s. Default: `0`. Seconds the shown zoom lags behind `zoom`, on a log scale so that zooming in and out feel the same. 0 jumps.
- `group` (Target group): integer of at least 0. Default: `0`. Frames every `CameraTarget` of this group instead of following: the middle of their weighted positions, and as close as `zoom` allows while all of them fit. It zooms out at once and in with `zoomSmoothing`. 0 is off.
- `minZoom` (Smallest zoom for the group): number of at least 0.001. Default: `0.25`. The furthest a group may make the camera zoom out.

### Limits

- `zones` (Use camera zones): true or false. Default: `false`. Takes the bounds of the `CameraZone` the followed target is in, over 0.4 s.
- `bounded` (Limit the view): true or false. Default: `false`. Shows nothing outside the rectangle below. The simulation keeps the camera's centre inside it; the canvas size is only known to the presentation, which therefore does the rest without writing it back.
- `minX`: number in px. Default: `0`. Only has an effect if `bounded` is `true`.
- `minY`: number in px. Default: `0`. Only has an effect if `bounded` is `true`.
- `maxX`: number in px. Default: `0`. Only has an effect if `bounded` is `true`.
- `maxY`: number in px. Default: `0`. Only has an effect if `bounded` is `true`.

## Example

From the preset Camera (`camera/camera`):

```json
{
  "Transform2D": {},
  "Camera2D": {}
}
```
