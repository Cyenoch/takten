# Sprite

Component of @takten/sprite.

## Fields

- `texture`: path of a texture, or "" for none. Default: `""`.
- `anchorX`: number. Default: `0.5`.
- `anchorY`: number. Default: `0.5`.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`.
- `alpha`: number from 0 to 1. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `zIndex`: integer. Default: `0`.
- `flipX`: true or false. Default: `false`.
- `flipY`: true or false. Default: `false`.
- `visible`: true or false. Default: `true`.

## Example

From the preset Player (`animation/player`):

```json
{
  "Transform2D": {},
  "Sprite": {},
  "AnimationPlayer": {}
}
```
