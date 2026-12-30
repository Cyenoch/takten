# PathTerrain2D

Component of @takten/path.

Static path geometry in local coordinates. Width and placement are authored in world units.

## Fields

- `path`: path of a path, or "" for none. Default: `""`. Edit in the source document.
- `fillTexture`: path of a texture, or "" for none. Default: `""`.
- `edgeTexture`: path of a texture, or "" for none. Default: `""`.
- `fillTint`: color as "#rrggbb". Default: `"#ffffff"`.
- `edgeTint`: color as "#rrggbb". Default: `"#ffffff"`.
- `layer`: name from the project's `layer` list. Default: the one with index 0.
- `zIndex`: integer. Default: `0`.

## Example

From the preset Path Terrain (`path/terrain`):

```json
{
  "Transform2D": {},
  "PathTerrain2D": {}
}
```
