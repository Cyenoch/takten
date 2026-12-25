# Tasks

## 1. Pooled pick staging and instanced GPU picking

- [ ] 1.1 Refactor `SpatialPicker.stage()` in `packages/backends/render-pixi/src/three/pick.ts` to reuse per-view pooled typed-array snapshots (detaching owned copies only for frozen target views) so pick-free frames eliminate per-mesh matrix, skeleton and instance-buffer heap allocations. Verify with allocation-bounded unit tests across 120 pick-free frames.
- [ ] 1.2 Replace exploded per-instance meshes in `pick.ts#buildSelection()` with single-draw instanced picking using a per-instance `tkPickId` RGB attribute and shared instanced ID material on WebGL2 and WebGPU, and preserve custom `@spatial` shader alpha-cutoff masks during picking. Verify with 500-instance batch picking and custom-shader cutout-hole pixel checks (“Picking inside a 500-instance batch and custom masked surface”).

## 2. Opaque textured wall interior occlusion and scratch-pooled culling

- [ ] 2.1 Update `packages/backends/render-pixi/src/three/visibility.ts` so proven opaque textured `Surface3D` box walls (`alphaMode === "opaque"`, valid facing, effective opacity `>= 1`, non-cutaway, opaque shader) participate in `Interior3D` occlusion culling, and replace per-frame `Matrix4`/`Box3`/`Vector3` allocations in `interiors()` and `scene.ts#select()` with module-scoped scratch buffers. Verify with textured-room doorway occlusion tests and mask-wall safety checks (“Textured opaque building hides interior props until doorway opens”).

## 3. Analytic terrain tangents and continuous CDLOD vertex morphing

- [ ] 3.1 Extend `heightfieldMesh` in `packages/math/src/heightfield.ts` to emit analytic orthonormal `tangents` (`Float32Array`, 4 floats/vertex) and optional coarse-stride interior morph deltas (`deltaY, deltaNx, deltaNy, deltaNz`, strictly `0` on perimeter and even vertices) without changing collision vertex ordering or triangle data. Verify analytic orthogonality, perimeter zero-delta invariants and exact collision parity with unit tests.
- [ ] 3.2 Add versioned `morphBand` control to `Terrain3D` in `@takten/graphics3d` with schema migration and regenerated docs (`bun run docs`), bind `tangent` and `tkMorphDelta` attributes in `three/scene.ts`, and apply view-distance vertex morphing across WebGL2/WebGPU terrain color, shadow depth and picking passes. Verify smooth morphing, crack-free tile edges, shadow/pick elevation agreement and zero collision drift (“Camera glides across terrain LOD morph band”, “Morphed terrain shadow and pick alignment across backends”).

## 4. End-to-end qualification

- [ ] 4.1 Run `bun run check`, `bun run test`, targeted WebGL2 and WebGPU pixel checks (`bun packages/backends/render-pixi/pixels/run.ts`), and `openspec validate --all --strict --no-interactive`, confirming zero simulation hash changes.

## Workflow follow-up

- Archive the change with `openspec archive optimize-spatial-picking-culling-and-terrain-lod` after implementation and review pass all gates.
