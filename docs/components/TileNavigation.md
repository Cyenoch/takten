# TileNavigation

Component of @takten/tilemap.

Put it on a `TileLayer`: one can walk where it has tiles, except where they are solid or their area is "blocked". With
`gridNavigation` the grid covers all layers that have it, and they must not move. With `meshNavigation` they may.

## Fields

- `order` (Navigation priority): integer from 0 to 255. Default: `0`. In every cell, the layer with the highest one that has an area or is solid decides; then the later layer of a map.
- `empty` (Area of empty cells): integer from 0 to 63. Default: `0`. Area of cells without a tile in any layer. 0 is blocked, 1 is normal ground.

## Example

With the defaults:

```json
{
  "TileNavigation": {}
}
```
