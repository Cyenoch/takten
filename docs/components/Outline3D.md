# Outline3D

Component of @takten/graphics3d.

Outline the displayed opaque and cutout surfaces of a primitive, model or ChildOf subtree.

## Fields

- `scope`: one of `"self"`, `"subtree"`. Default: `"self"`. Apply to this entity alone or include descendants in the same World.
- `part`: text. Default: `""`. Named part in the displayed model. Empty selects the whole drawable.
- `color`: color as "#rrggbb". Default: `"#ffe066"`. Display color in sRGB.
- `widthPixels`: number from 0 to 127 in px. Default: `4`. Width in physical pixels of each view. Zero disables selection.
- `opacity`: number from 0 to 1. Default: `1`. Opacity in front of the scene.
- `occludedOpacity`: number from 0 to 1. Default: `0`. Opacity behind opaque surfaces. Zero hides occluded lines.
- `priority`: integer. Default: `0`. Higher wins when two silhouettes are equally near the same pixel.

## Example

With the defaults:

```json
{
  "Outline3D": {}
}
```
