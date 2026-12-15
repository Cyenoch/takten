# Primitive2D

Component of @takten/shapes.

A rectangle (with round corners) or an ellipse around the entity's position.

## Fields

- `texture`: path of a texture, or "" for none. Default: `""`. Handle from `assets.texture(path)`; 0 is plain colour.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `alpha`: number from 0 to 1. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `zIndex`: integer. Default: `0`.
- `visible`: true or false. Default: `true`.
- `kind` (Shape): one of `"ellipse"`, `"rect"` (Rectangle). Default: `"rect"`. A `PrimitiveKind`.
- `width`: number of at least 0 in px. Default: `32`.
- `height`: number of at least 0 in px. Default: `32`.
- `radius` (Corner radius): number of at least 0 in px. Default: `0`. Only has an effect if `kind` is `"rect"`. Corner radius of a rectangle; half the shorter side makes a capsule.
- `fill` (Fill color): color as "#rrggbbaa". Default: `"#ffffffff"`. 0xRRGGBBAA.
- `stroke` (Stroke color): color as "#rrggbbaa". Default: `"#ffffffff"`. 0xRRGGBBAA, drawn inside the edge.
- `strokeWidth`: number of at least 0 in px. Default: `0`.
- `pieces` (Pieces of a full circle): integer from 8 to 255. Default: `48`. Straight pieces of a full circle.
- `smooth` (Smooth edges): true or false. Default: `true`. Edges fade out over one pixel instead of being jagged. Turn it off for pixel art.

## Example

From the preset Ellipse (`shapes/ellipse`):

```json
{
  "Transform2D": {},
  "Primitive2D": {
    "kind": "ellipse",
    "width": 64,
    "height": 64
  }
}
```
