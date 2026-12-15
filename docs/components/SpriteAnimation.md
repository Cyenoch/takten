# SpriteAnimation

Component of @takten/sprite.

Plays a texture sequence by writing `Sprite.texture`. To restart it, set `position` to 0 and `playing` to true.

## Fields

- `sequence`: path of a sequence, or "" for none. Default: `""`. Handle from `assets.sequence(name)`; 0 leaves the sprite alone.
- `fps` (Frames per second): number. Default: `12`. Frames per scaled second; negative plays backwards.
- `loop`: true or false. Default: `true`.
- `playing`: true or false. Default: `true`. Turns false by itself when a non-looping animation ends; the last frame stays.
- `position` (Current frame): number. Default: `0`. In frames: 2.5 is halfway through the third frame.

## Example

From the preset Animated sprite (`sprite/animated-sprite`):

```json
{
  "Transform2D": {},
  "Sprite": {},
  "SpriteAnimation": {}
}
```
