# Why

Takten's 3D draw-call batching and frustum culling leave four major scaling ceilings in place for dense environments, modular kits, and animated character crowds:

1. **Multipart static models cannot instance (`packages/backends/render-pixi/src/three/scene.ts:1179-1182`, `instances.ts:185-194`)**: Any `Model3D` with `parts.length > 1` (such as a two-material tree, prop, or building) falls back immediately to `"posed or multipart model"`. Two hundred 3-material trees emit 600 draw calls instead of 3 instanced draws.
2. **Heterogeneous geometries sharing a material cannot merge**: Modular architectural kits, terrain props, and `.voxel` assets frequently share identical PBR material layouts and atlases while having distinct vertex buffers, preventing `InstancedMesh` merging even though Three.js `0.188.0` natively ships `BatchedMesh` with per-object frustum culling and multi-draw indirect support.
3. **Skinned crowds cannot instance (`instances.ts:126`)**: Every `SkinnedMesh` returns `"skinning"` fallback, emitting one draw call and one bone-matrix upload per animated character even when dozens of crowd actors share identical mesh geometry and material.
4. **Unconditional frustum-culling disable on skinned and morph meshes (`scene.ts:1173-1178`)**: `mesh.frustumCulled = !(mesh instanceof SkinnedMesh || mesh.morphTargetInfluences || hasShear(mesh.matrixWorld))` disables frustum culling completely for every animated character in the world, submitting off-screen characters behind the camera to vertex skinning and shadow passes every frame.

# What Changes

- **Per-submesh rigid instancing for multipart models**: Decompose unposed or rest-posed multipart rigid `Model3D` hierarchies into per-primitive world-baked instance submissions grouped by `(geometry, material, renderFlags)` so multi-material models instance cleanly alongside single-part models.
- **Heterogeneous multi-geometry batching (`BatchedMesh`)**: Add an opt-in/automatic `BatchedMesh` batcher using Three.js `0.188.0`'s native `BatchedMesh` to pack compatible static geometries sharing a material and vertex attribute layout into single multi-draw submissions (leveraging `EXT_multi_draw_indirect` on WebGL2 and indirect draws on WebGPU) with `perObjectFrustumCulled` and `PhysicalResourceLedger` tracking.
- **Instanced skinned crowds (shared bone-palette texture + optional VAT)**: Batch compatible `SkinnedMesh` actors sharing geometry, skeleton joint count, and material into a single instanced draw reading per-instance joint matrices from rows of a shared `RGBA32F`/`RGBA16F` bone-palette texture indexed by an instanced `tkSkinRow` attribute, plus optional offline Vertex Animation Texture (VAT) baking for distant rigid/skinned crowds.
- **Conservative bone-envelope & morph-delta frustum bounds**: Precompute bind-space per-joint bounding sphere radii and max morph displacement extents at model load time and update tight world-space bounding spheres per frame for `SkinnedMesh` and morph-target meshes so off-screen animated actors are frustum-culled accurately without edge popping.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Enable multipart rigid submesh instancing, `BatchedMesh` heterogeneous batching, instanced bone-palette skinned crowds, optional VAT playback, and tight bone/morph frustum culling with full `BatchStats` attribution.
- `system-rendering-shaders` — Define the shared bone-palette texture lookup (`tkSkinRow`) and optional VAT vertex decoding across WebGL2 (`precision highp float;`) and WebGPU (TSL), compatible with color, shadow, and GPU pick passes.

# Impact

- **Affected packages**: `packages/backends/render-pixi`, `packages/core/render`, `packages/features/graphics3d`, `packages/tools/media` (optional VAT baking).
- **Dependencies**: Reuses native `BatchedMesh`, `InstancedMesh`, and `DataTexture` already bundled in installed `three@0.188.0`. Zero new runtime dependencies.
- **Determinism**: Presentation batching and culling only; identical visual output and zero simulation impact.

# Non-Goals

- Meshlet / GPU-driven cluster visibility-buffer rendering.
- Automatic skeletal joint decimation or procedural runtime animation retargeting.
