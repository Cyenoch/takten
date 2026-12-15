# SpriteOutline

Component of @takten/sprite.

Draws a line around the entity and everything below it (`ChildOf`). With a `SortGroup` on the entity it goes around
the whole group, without lines between its parts. It is made of silhouettes behind the picture, so the texture needs
no empty border, and see-through parts of the picture show it.

## Fields

- `color`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `alpha`: number from 0 to 1. Default: `1`.
- `width`: number of at least 0 in px. Default: `2`. Logical pixels on the screen, the same at every zoom of the main camera.

## Example

With the defaults:

```json
{
  "SpriteOutline": {}
}
```
