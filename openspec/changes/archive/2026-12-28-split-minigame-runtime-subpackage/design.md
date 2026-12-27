## Context

@takten/build owns host scripts, manifests and size reports. Startup precedes simulation.

## Decisions

Bundle the screen separately so platform and game initialize only after host load success. Share the screen and chunk cache through the host global. Use the existing Bun graph and esbuild map composition to place the entry closure in the runtime package. Reserve authored asset, remote, code and WASM roots in the naming policy used for manifests and accounting.

## Risks and migration

Custom screens bring their imports into the shell. Show download errors on the same screen. Projects migrate on rebuild. Web, native, headless and deterministic stepping are outside this change.
