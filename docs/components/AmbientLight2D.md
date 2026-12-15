# AmbientLight2D

Component of @takten/light2d.

The light where no lamp shines. Without one it is full white, so lights only brighten; a dark one makes night.
Several add up. It works without any lamps too, as a tint over the layers in its mask.

## Fields

- `enabled`: true or false. Default: `true`.
- `color`: color as "#rrggbb". Default: `"#ffffff"`.
- `energy`: number of at least 0. Default: `1`.
- `layerMask`: names from the project's `layer` list, separated by spaces. Default: all.

## Example

From the preset Ambient light (`light2d/ambient-light`):

```json
{
  "AmbientLight2D": {
    "color": "#404860"
  }
}
```
