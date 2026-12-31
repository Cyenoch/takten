## 1. Multipart Rigid Instancing & Tight Skinned/Morph Frustum Bounds

- [x] 1.1 Precompute per-joint bind-space bounding spheres and per-morph-target max displacement radii during model load in `packages/backends/render-pixi/src/three/modelLoader.ts` and update per-frame `boundingSphere` in `scene.ts` so `SkinnedMesh` and morph meshes stay `frustumCulled = true` without edge popping.
- [x] 1.2 Remove the single-part-only instancing restriction in `packages/backends/render-pixi/src/three/scene.ts` and `instances.ts` so rigid multipart `Model3D` submeshes submit per-primitive world transforms to `Instances` while preserving `SurfaceOverride3D`, shadows, and GPU picking entity IDs.
- [x] 1.3 Add unit/render tests confirming off-screen skinned actors are culled, extended-limb actors near frustum edges remain visible, and 100 3-part rigid models emit 3 instanced draws.
- [x] 1.4 Group inactive cutaway marks on non-casting ranged placements per view and verify alternating views, held picks, shadow coverage and interior visibility.

## 2. Heterogeneous Multi-Geometry `BatchedMesh`

- [x] 2.1 Implement `BatchedMesh` batching for compatible static multi-geometry groups in `packages/backends/render-pixi/src/three/instances.ts` with vertex-layout compatibility keys, capacity hysteresis, `perObjectFrustumCulled`, `PhysicalResourceLedger` tracking, and `BatchStats` attribution.
- [x] 2.2 Add tests verifying distinct static geometries sharing one material merge into a single `BatchedMesh` draw across WebGL2 and WebGPU, respect capacity overflow splits, and pass pick/shadow parity checks.

## 3. Instanced Skinned Crowds & Optional VAT

- [x] 3.1 Implement shared float bone-palette texture packing and per-instance `tkSkinRow` vertex skinning across WebGL2 (`texelFetch` in isolated `onBeforeCompile` for color, shadow, and pick materials) and WebGPU (TSL `skinningNode`), with clean overflow splitting and capability fallback.
- [x] 3.2 Add optional offline VAT baking helper in `packages/tools/media` and runtime VAT playback binding for distant `VisibilityRange3D` crowd LODs.
- [x] 3.3 Add tests comparing instanced skinned crowd pose/normals/shadows/picks against individual `SkinnedMesh` ground truth across WebGL2 and WebGPU, then run `bun run check` and `bun run test`.

Acceptance note – The project owner waived the remaining integration gate in 3.3. The individual and grouped render comparisons are recorded in [verification](verification.md). The repository checks are tracked separately for the combined revision.
