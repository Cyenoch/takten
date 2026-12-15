# Mapmaker

Two maps that `@takten/procgen` makes from a painted sample: a crypt and a country with roads. Space, a click or the first gamepad button makes another one.

```bash
bun packages/tools/cli/src/main.ts dev examples/mapmaker
bun packages/tools/cli/src/main.ts editor examples/mapmaker
```

- `assets/*.wfc.json` are the rules: the sample, names, constraints and edges. `assets/*.tilemap.json` are the maps, made with the command `wfc.generate`.
- `scenes/crypt.scene` starts. For the country, change `startScene` in `takten.json`.
- `bun scripts/art.ts` draws the pictures of the tiles.
