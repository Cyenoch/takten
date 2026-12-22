# LightOccluder2D

Component of @takten/light2d.

Blocks light along its outline, in local units of the transform (scale included).

## Fields

- `enabled`: true or false. Default: `true`.
- `cull` (Edges without shadow): one of `"back"`, `"front"`, `"none"`. Default: `"front"`. An `OccluderCull`.
- `mask` (Occluder kinds): names from the project's `light2d` list, separated by spaces. Default: all.
- `closed`: true or false. Default: `true`. Joins the last point to the first. An open line has its body on the right-hand side of its direction.
- `pointCount`: integer from 0 to 12. Default: `0`. Derived from `points`, one per 2 items. Edit the list to change it.
- `points`: object with up to 24 items in the order of their keys, each: number in px. Default: empty. Edit in the source document. x0, y0, x1, y1, ... in either winding when closed; need not be convex.

## Example

From the preset Occluder (`light2d/occluder`):

```json
{
  "Transform2D": {},
  "LightOccluder2D": {
    "points": {
      "a-x": -16,
      "a-y": -16,
      "b-x": 16,
      "b-y": -16,
      "c-x": 16,
      "c-y": 16,
      "d-x": -16,
      "d-y": 16
    }
  }
}
```
