# Map import corpus v1

The original [tilemap comparison](../../../features/tilemap/README.md) survives as totals in commit `cffd6c8e`. Its manifest and reference images are missing. This replacement uses the authors' sample maps from the same releases. Its counts describe import receipts and selected measurements. The historical counts described complete renders.

| Source                                                                                                                       | Cases | Exact | Converted | Blocked |
| ---------------------------------------------------------------------------------------------------------------------------- | ----: | ----: | --------: | ------: |
| [Tiled 1.12.2 examples](https://github.com/mapeditor/tiled/tree/1fd984638f9898af920103799bcd68b467287295/examples)           |    22 |     4 |        11 |       7 |
| [LDtk 1.5.3 samples](https://github.com/deepnight/ldtk/tree/72c75f1abfdc28f58522b858c6a69fe4af6a9522/app/extraFiles/samples) |    35 |     5 |         0 |      30 |
| Total                                                                                                                        |    57 |     9 |        11 |      37 |

**Exact** means the importer recorded no changes. **Converted** means it recorded conversions only. **Blocked** means some differences still need review, even when the sampled image or stored tile placements match. A blocked case can include successful conversions.

## Reproduce the report

Run from the repository root with project dependencies installed. These Fish commands use GitHub CLI and the macOS 13+ release of Tiled. The downloads and the JSON Lines report stay in a new temporary directory. Reuse the last two commands for an offline rerun.

```fish
set corpus (mktemp -d /tmp/takten-maps.XXXXXX)
gh release download v1.12.2 -R mapeditor/tiled --archive=zip -O "$corpus/examples.zip"
gh release download v1.5.3 -R deepnight/ldtk --archive=zip -O "$corpus/ldtk.zip"
gh release download v1.12.2 -R mapeditor/tiled -p '*13+.zip' -O "$corpus/tiled.zip"
unzip -q "$corpus/examples.zip" '*/examples/*' -d "$corpus"
unzip -q "$corpus/ldtk.zip" '*/app/extraFiles/samples/*' -d "$corpus"
unzip -q "$corpus/tiled.zip" -d "$corpus"
bun packages/tools/media/tests/mapCorpus.ts "$corpus" "$corpus/Tiled.app/Contents/MacOS" > "$corpus/report.jsonl"
echo "$corpus/report.jsonl"
```

[The runner](mapCorpus.ts) checks the sample paths and file digests, works on temporary copies and verifies 57 distinct case names. Each output line includes `name`, the measurements and the importer's `coverage`. Inspect `coverage.conversions` and `coverage.differences` for each location, reason and occurrence count. The runner fails on unexpected statuses, placements or pixel differences. It uses the tilemap import APIs and the media plugin's atlas baker. It does not publish assets or capture a game viewport.

## What the cases measure

### Tiled

All 22 TMX maps participate, including the nine sewer rules and both object-only Sticker Knight maps. Tiled embeds tilesets and resolves XML templates when exporting JSON. The two block probes check the resolved position, size, friction and image of object 111. Template identity is outside this export.

For each map, `tmxrasterizer` draws the selected layer from the original TMX at native size, including hidden rule layers. The probe checks the imported frame's centre against a position worked out from the source grid and offsets. It compares that frame's pixels with a window of the rasterizer output, accounting for the flips and quarter turn used by these samples. Diamond and hexagon probes use interiors to avoid neighboring images. Two fully transparent pixels compare equal regardless of RGB. The report gives the layer, cell or object, window, differing pixel count and first differing location and RGBA values.

- **21 windows match.** Across all 22 windows the runner compares 18,596 pixels. Terrain inference and parallax can still block a matching sample.
- **Color keys.** Eleven maps declare the sewer atlas. The runner checks its complete decoded RGBA against an independent reference made by setting alpha to zero on all 7,194 magenta pixels. Ten windows use this atlas directly. In rules 003, 004, 005, 006 and 008, `beforeColorKey` records 336, 527, 337, 496 and 337 different pixels, respectively. All five reach zero after conversion.
- **Hexagonal turns.** In `test_hexagonal_tile_60x60x30`, 606 of 1,600 pixels differ at cell (1, 0). The first difference is at (55, 40). The import blocks four 60° turns starting at (1, 0) and four 120° turns starting at (2, 0).

### LDtk

Use the first six levels in file order from each project with tile artwork, or all levels for smaller projects. Add `Shop`, the largest GridVania level by stored tile count (2,470). `SeparateLevelFiles` contains only IntGrid values. Each case imports one level with the project's full definitions so another level's diagnostics cannot change its receipt.

The reference is the saved `gridTiles` and `autoLayerTiles` output. The runner checks world position, layer order, visibility, opacity, offsets, frame rectangles, atlas identity, flips and the ordered stack at each tile origin. All 36,327 placements match, including 930 off-grid tiles represented as objects. The report gives both counts per level. Editable rules, entity artwork and background placement account for additional review items.

The six Free Layout cases reference `NuclearBlaze_by_deepnight.aseprite`. The runner checks the entire baked RGBA image against a digest calculated independently from the indexed cel. To reproduce it, inflate the single 304 × 256 cel, map each nonzero index through the file's RGBA palette and place the result at (0, 0) on a transparent 576 × 544 canvas. Hash the row-major RGBA bytes with SHA-256. All six conversions match. The levels retain blocking diagnostics for rules and objects.
