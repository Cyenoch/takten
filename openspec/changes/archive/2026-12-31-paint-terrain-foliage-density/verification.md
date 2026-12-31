# Terrain foliage density verification

On 31 December 2026 the focused checks passed on macOS arm64 with Bun 1.5.0. The editor runs used the project’s Chrome test host and a temporary copy of the integration checkout.

## Terrain data and placement

- The terrain suite passed 17 tests. A 2 × 1 cell file round-tripped with and without density. Raising a vertex and painting its tint preserved the six probabilities. Invalid counts and out-of-range, nonnumeric and nonfinite samples identified the file and the density field or sample index.
- The sampler read both sides of the 01–10 diagonal, the diagonal itself, internal and outer edges and a corner. Missing masks and positions off the grid gave zero. The [runnable example](../../../../packages/features/graphics3d/README.md#scatter-from-painted-density) yielded 67 poses. Generating its two halves separately reproduced the complete list.
- The public stroke command covered a 4 × 2 cell crop, interrupted paths and repeated coverage. A target of 0.8 at strength 0.5 produced center and falloff samples of 0.4 and 0.2. A zero target erased the line. Zero strength, a miss and erasing an empty mask added no history. Undo restored the prior document, including the absence of the original mask.
- The viewport suite passed 22 tests. On a 4 × 4 m slope with seed 430 and spacing 0.5 m, 64 full-density poses matched the project-supplied rule. Thinning retained each survivor’s position, orientation and scale. The south and north halves generated in reverse order matched one region after concatenation in spatial order. Another stroke crossed the crop boundary and resumed with an untouched sample in the gap. The neighboring tile sampled the shared edge.

## Editor and Play

The [editor exercise](../../../../packages/tools/editor/scripts/terrainDensity.ts) used a 24 × 16 cell slope with 425 heights and tints. Two placements shared the same 9 × 6 m crop. One inherited rotation and scale from a parent, and the other had its own transform and stride 2. The round brush used a 2 m radius, 85% target and 100% strength. The peak sample was 0.845617 after falloff. The saved height and tint arrays matched the input.

The light English viewport at 1440 × 900 and the Chinese viewport at 960 × 700 passed bounds, text overflow and pointer hit checks on the visible toolbar controls. Toggling the eraser restored the previous density. The existing sculpt and tint editor exercise also passed, including cancellation, undo, redo and reopening.

The two 435 × 266 pixel regions around the visible tiles changed by 2,073 and 1,718 pixels after painting. Erasing changed 1,219 and 1,027 pixels relative to the painted frame. Escape during an erase, one undo after a committed erase and a fresh server reopening the saved file each restored both painted regions exactly.

With the erased revision on disk, Play used the unsaved undo result. After saving and reopening, Play used the same placements. Both runs sampled the actual game canvas at the projected centers of all 40 poses on each tile. The 880 × 494 interior of the two game captures matched byte for byte. The editor uses instanced markers over a brush-centered patch up to 64 m across on large tiles. The game fixture creates its own presentation geometry.

## Collision, recording and resources

Five targeted Play and recording tests passed. A density-only edit preserved the saved and live content hashes, the Rapier heightfield fingerprint, the stepped world hash, the downward ray and the sphere sweep. The recording verified after repainting. Raising the same corner by 0.75 m changed the geometry fingerprint and recording identity. The ray hit at local (−1, 0.5) moved from Y = 0 to Y = 0.5625 m. Importing a recording against changed heights triggered the existing content mismatch check.

Two renderer tests checked geometry reuse. The browser scene retained its terrain geometry and both native level handles survived the density change. The native test observes submitted mesh handles in the scene harness. The visual checks used the desktop browser editor.

## Reproduction

Run from the repository root with Fish. The density script accepts an output folder for screenshots.

```fish
bun test packages/features/graphics3d/src/terrain.test.ts
bun test packages/backends/render-native/src/spatialScene.test.ts packages/backends/render-pixi/src/three/scene.test.ts -t 'both native terrain levels|replacing, undoing and deleting terrain'
cd packages/tools/editor
bun test src/client/viewport/terrainBrush.test.ts
bun test src/client/play/hashes.test.ts src/client/play/reproImport.test.ts -t 'recordings include declared terrain|Play retains captured heights|disk Play keeps its capture|Play protects only opted-in terrain'
bun scripts/terrain.ts
bun scripts/terrainDensity.ts ../../../.scratch/terrain-density
```
