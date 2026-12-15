# SpriteNormal

Component of @takten/light2d.

Gives a `Sprite`, also with a `NineSlice` or `TilingSprite`, or a `SkinnedMesh2D` a surface that lights shade by
direction. What is flat in the map keeps its light. Tiles have theirs in the tile set.

## Fields

- `texture`: path of a texture, or "" for none. Default: `""`. Handle of a normal map with the layout of the picture's texture: x right, y up, z towards the viewer.
- `strength`: number. Default: `1`. 0 is flat, 1 as painted.
- `specular`: number of at least 0. Default: `0`. Brightness of highlights.

## Example

With the defaults:

```json
{
  "SpriteNormal": {}
}
```
