# NineSlice

Component of @takten/sprite.

Next to a `Sprite`: draws its texture at any size while the corners keep theirs. When the size is smaller than
the borders, the borders shrink together.

## Fields

- `width`: number of at least 0 in px. Default: `64`. World units. `Sprite.anchorX`, `anchorY` apply to this size.
- `height`: number of at least 0 in px. Default: `64`.
- `scale` (Border scale): number of at least 0.001. Default: `1`. World units per texture pixel of the borders and tiles, e.g. 0.5 for a texture made at twice the size.
- `fillX`: one of `"stretch"`, `"tile"`, `"tile-fit"` (Tile whole pieces). Default: `"stretch"`. A `SliceFill` for each axis.
- `fillY`: one of `"stretch"`, `"tile"`, `"tile-fit"` (Tile whole pieces). Default: `"stretch"`.
- `drawCenter`: true or false. Default: `true`.

### Borders

- `left`: number of at least 0 in px. Default: `0`. Borders in texture pixels.
- `top`: number of at least 0 in px. Default: `0`.
- `right`: number of at least 0 in px. Default: `0`.
- `bottom`: number of at least 0 in px. Default: `0`.

## Example

From the preset Nine slice (`sprite/nine-slice`):

```json
{
  "Transform2D": {},
  "Sprite": {},
  "NineSlice": {}
}
```
