# Tasks

## 1. Pooled pick staging and instanced GPU picking

- [x] 1.1 Reuse per-view numeric pick storage after publication and outstanding reads release it. Test 120 frames without picks, held targets, discarded frames and delayed reads.
- [ ] 1.2 Replace exploded per-instance meshes in `pick.ts#buildSelection()` with single-draw instanced picking using a per-instance `tkPickId` RGB attribute and shared instanced ID material on WebGL2 and WebGPU, and preserve custom `@spatial` shader alpha-cutoff masks during picking. Verify with 500-instance batch picking and custom-shader cutout-hole pixel checks (“Picking inside a 500-instance batch and custom masked surface”).
- [x] 1.3 Allow games to disable display pick snapshots explicitly. Verify first-frame picking by default, editor selection, overlay exclusion and a release build with display picking disabled.

## 2. Opaque textured wall interior occlusion and scratch-pooled culling

- [ ] 2.1 Update `packages/backends/render-pixi/src/three/visibility.ts` so proven opaque textured `Surface3D` box walls (`alphaMode === "opaque"`, valid facing, effective opacity `>= 1`, non-cutaway, opaque shader) participate in `Interior3D` occlusion culling, and replace per-frame `Matrix4`/`Box3`/`Vector3` allocations in `interiors()` and `scene.ts#select()` with module-scoped scratch buffers. Verify with textured-room doorway occlusion tests and mask-wall safety checks (“Textured opaque building hides interior props until doorway opens”).

## 3. Analytic terrain tangents and continuous vertex morphing

- [x] 3.1 Extend `@takten/math` with analytic terrain tangents and optional nested levels. Verify tangents, unchanged perimeter, exact diagonal interpolation across a stride switch on irregular rectangles, and exact collision geometry.
- [x] 3.2 Add versioned `Terrain3D.morphBand` and regenerated docs. Select Three morph targets by view and projected error, use analytic tangents in managed PBR and cull bounded terrain. Verify open and zoomed cameras, crack-free transitions and shadow/depth/pick agreement on WebGL2 and WebGPU.

## 4. End-to-end qualification

- [ ] 4.1 Run `bun run check`, `bun run test`, targeted WebGL2 and WebGPU pixel checks (`bun packages/backends/render-pixi/pixels/run.ts`), and `openspec validate --all --strict --no-interactive`, confirming zero simulation hash changes.

## Workflow follow-up

- Archive the change with `openspec archive optimize-spatial-picking-culling-and-terrain-lod` after implementation and review pass all gates.
