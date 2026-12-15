# TilingSprite

Component of @takten/sprite.

Next to a `Sprite`: repeats its texture over an area. An axis with size 0 is endless: it always covers
everything the cameras show, with one tile sitting where the plain sprite would be. With `Parallax` that makes a
scrolling backdrop.

## Fields

- `width`: number of at least 0 in px. Default: `0`. World units; 0 is endless.
- `height`: number of at least 0 in px. Default: `0`.
- `offsetX`: number in px. Default: `0`. Moves the pattern inside the area, in world units.
- `offsetY`: number in px. Default: `0`.
- `scaleX`: number. Default: `1`. World units per texture pixel.
- `scaleY`: number. Default: `1`.
- `mirrorX`: true or false. Default: `false`. Every second tile is flipped, which hides the seams of a texture that does not repeat.
- `mirrorY`: true or false. Default: `false`.

## Example

From the preset Parallax background (`sprite/parallax-background`):

```json
{
  "Transform2D": {},
  "Sprite": {},
  "TilingSprite": {},
  "Parallax": {
    "factorX": 0.5,
    "factorY": 0.5
  }
}
```
