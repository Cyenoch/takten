# TileLayer

Component of @takten/tilemap.

Shows one layer of a tile map at the entity's transform. The values here come on top of what the map says, so the
defaults show the layer as it was drawn. Needs `addTransform`; `spawnTilemap` adds one entity per layer.
With another `map` or `index` the entity shows that layer, without the changes made to the one before.

## Fields

- `map`: path of a tilemap, or "" for none. Default: `""`. Edit in the source document. Handle from `Tilemaps.file` or `Tilemaps.define`; 0 shows nothing.
- `index` (Layer of the map): integer from 0 to 255. Default: `0`. Which layer of the map.
- `layer`: name from the project's `layer` list. Default: the one with index 0. `layers.index(name)` of the renderer.
- `zIndex`: integer. Default: `0`. Added to the z of the map's layer.
- `tint`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB, multiplied with the map's tint.
- `alpha`: number from 0 to 1. Default: `1`.
- `visible`: true or false. Default: `true`.
- `collision` (Make colliders): true or false. Default: `true`. Whether `tilemapPhysics2dPlugin` makes the tiles of this layer solid. Navigation does not look at it.
- `occlusion` (Make occluders): true or false. Default: `true`. Whether `tilemapLight2dPlugin` makes occluders from this layer.

## Example

From the preset Layer (`tilemap/layer`):

```json
{
  "Transform2D": {},
  "TileLayer": {}
}
```
