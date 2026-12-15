# Share burst draws

## Why

A busy fight starts about a thousand one-particle bursts a second. Each burst stays alive for its effect's whole `duration` (one second by default) after its last particle is gone, and the renderer draws each burst as its own mesh. In a heavy downstream endless-wave scene this was about 2,800 particle views and 1,100 meshes per frame for 1,200 particles, which took about a third of the frame and dropped the game to 36–44 fps.

## What Changes

A non-looping effect whose emission comes only from bursts ends once its last burst has fired and its particles, trails and follow-up effects are gone. Bursts that have no emitter and no outline are drawn together, one mesh per layer, z-index, blend mode and texture source, with each burst's place, tint and alpha folded into its vertices.
