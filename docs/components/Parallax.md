# Parallax

Component of @takten/sprite.

Draws the entity and everything below it (`ChildOf`) shifted, so that it seems to move at another speed than the
world when the camera moves. Only the picture shifts: transforms and collisions stay where they are, which is
why every machine simulates the same. In split screen and render targets it follows the camera of each view.

## Fields

- `factorX`: number. Default: `1`. 1 moves with the world, 0 stays fixed to the screen, above 1 is a foreground.
- `factorY`: number. Default: `1`.
- `driftX`: number in px/s. Default: `0`. World units per simulated second, e.g. drifting clouds.
- `driftY`: number in px/s. Default: `0`.
- `repeatX`: number of at least 0 in px. Default: `0`. World units after which it comes round again: leaving on one side, it enters on the other. Choose it larger than the view plus the entity. 0 is off. A backdrop without gaps is a `TilingSprite` instead.
- `repeatY`: number of at least 0 in px. Default: `0`.
- `minX`: number in px. Default: `-10000000`. Scrolls while the centre of the camera is between these; beyond them it stays fixed to the screen.
- `maxX`: number in px. Default: `10000000`.
- `minY`: number in px. Default: `-10000000`.
- `maxY`: number in px. Default: `10000000`.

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
