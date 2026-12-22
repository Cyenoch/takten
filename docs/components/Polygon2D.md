# Polygon2D

Component of @takten/shapes.

A filled outline, convex or not, in either winding.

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
- `vertexColors` (Use vertex colors): true or false. Default: `false`. Uses `colors` (0xRRGGBBAA per point) on top of the tint.
- `colors` (Vertex colors): object with up to 32 items in the order of their keys, each: color as "#rrggbbaa". Default: empty. Only has an effect if `vertexColors` is `true`. Edit in the source document.
- `textureX` (Texture offset X): number in px. Default: `0`. The texture on the shape: one texture pixel is one unit, then moved, turned (radians) and scaled.
- `textureY` (Texture offset Y): number in px. Default: `0`.
- `textureRotation`: angle in radians. Default: `0`.
- `textureScaleX`: number. Default: `1`.
- `textureScaleY`: number. Default: `1`.
- `wrap` (Outside the texture): one of `"clamp"`, `"mirror"`, `"repeat"`. Default: `"repeat"`. A `TextureWrap`.
- `invertBorder` (Fill outside up to): number of at least 0 in px. Default: `0`. Above 0 everything around the outline is filled instead, up to this far from its bounds.
- `smooth` (Smooth edges): true or false. Default: `false`. Edges fade out over one pixel instead of being jagged. Where two shapes touch, the ground shows through a little.

## Example

From the preset Polygon (`shapes/polygon`):

```json
{
  "Transform2D": {},
  "Polygon2D": {
    "points": {
      "p0x": 0,
      "p0y": -32,
      "p1x": 32,
      "p1y": 32,
      "p2x": -32,
      "p2y": 32
    }
  }
}
```
