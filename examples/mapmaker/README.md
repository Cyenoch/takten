# Mapmaker

Two maps that `@takten/procgen` makes from a painted sample: a crypt and a country with roads. Space, a click or the first gamepad button makes another one.

```bash
bun packages/tools/cli/src/main.ts dev examples/mapmaker
bun packages/tools/cli/src/main.ts editor examples/mapmaker
```

- `assets/*.wfc.json` contain the sample, names, constraints and edges for `wfc.generate`. The crypt and country maps contain editable cells.
- `scenes/crypt.scene` starts. For the country, change `startScene` in `takten.json`.
- `bun scripts/art.ts` draws the pictures of the tiles.

## Turn a procedural orchard into editable tiles

1. Open `scenes/orchard.scene`, select `grove`, then open the Tilemap panel. The map uses the same `orchard` generator in `src/orchard.ts` for preview and play. Version 1 uses seed 17 and density 0.65. The rule owns every cell until conversion.
2. Set the region to X −16, Y −8, width 32, height 16. Choose **Preview crop** and inspect the grove, including the clear path along Y 0. Check the layer's reference to `country.tileset.json`.
3. Choose **Convert crop to editable tiles** to replace the generator at that path with just those 512 cells. Coordinates outside the crop become empty. If the rules, options or tile set change, preview again.
4. Paint one cell on the path. Undo once to restore the reviewed cells, then undo again to restore the generator, options, layer settings and seed.
