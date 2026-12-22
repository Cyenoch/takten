# Line2D

Component of @takten/shapes.

A line of any width through points.

## Fields

- `texture`: path of a texture, or "" for none. Default: `""`. Handle from `assets.texture(path)`; 0 is plain colour.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `alpha`: number from 0 to 1. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `zIndex`: integer. Default: `0`.
- `visible`: true or false. Default: `true`.
- `outline` (Outline file): path of a shape, or "" for none. Default: `""`. Handle from `Shapes.outlines`; 0 uses `points`.
- `pointCount`: integer from 0 to 32. Default: `0`. Derived from `points`, one per 2 items. Edit the list to change it.
- `points`: object with up to 64 items in the order of their keys, each: number in px. Default: empty. Edit in the source document. x0, y0, x1, y1, ... in local units.
- `closed`: true or false. Default: `false`.
- `width`: number of at least 0 in px. Default: `10`.
- `widthCurve`: path of a curve, or "" for none. Default: `""`. Handle from `Shapes.curves`: factor for the width along the line.
- `gradient`: path of a gradient, or "" for none. Default: `""`. Handle from `Shapes.gradients`: colour along the line.
- `joint` (Corner style): one of `"bevel"`, `"miter"` (Pointed), `"round"`. Default: `"miter"`. A `LineJoint`.
- `beginCap` (Start cap): one of `"butt"` (Flat), `"round"`, `"square"`. Default: `"butt"`. Only has an effect if `closed` is `false`. `LineCap`s; a closed line has none.
- `endCap`: one of `"butt"` (Flat), `"round"`, `"square"`. Default: `"butt"`. Only has an effect if `closed` is `false`.
- `miterLimit`: number of at least 0. Default: `4`. Only has an effect if `joint` is `"miter"`. Corners longer than this many half widths are drawn as bevels.
- `roundPieces` (Pieces of round corners): integer from 2 to 255. Default: `12`. Straight pieces per half circle in round joints and caps.
- `textureMode`: one of `"stretch"`, `"tile"`. Default: `"stretch"`. A `LineTexture`.
- `smooth` (Smooth edges): true or false. Default: `true`. Edges fade out over one pixel instead of being jagged. Turn it off for pixel art.

## Example

From the preset Line (`shapes/line`):

```json
{
  "Transform2D": {},
  "Line2D": {
    "points": {
      "p0x": -50,
      "p0y": 0,
      "p1x": 50,
      "p1y": 0
    }
  }
}
```
