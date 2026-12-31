# Why

The baseline at `f9eeda6f` had four scaling limits in dense environments, modular kits and animated crowds.

1. **Multipart static models cannot instance (`packages/backends/render-pixi/src/three/scene.ts:1179-1182`, `instances.ts:185-194`)**: Any `Model3D` with `parts.length > 1` (such as a two-material tree, prop, or building) falls back immediately to `"posed or multipart model"`. Two hundred 3-material trees emit 600 draw calls instead of 3 instanced draws.
2. **Heterogeneous geometries sharing a material cannot merge**: Modular architectural kits, terrain props, and `.voxel` assets frequently share identical PBR material layouts and atlases while having distinct vertex buffers. Three.js `0.188.0` offers `BatchedMesh` with per-object frustum culling and backend-dependent draw submission.
3. **Skinned crowds cannot instance (`instances.ts:126`)**: Every `SkinnedMesh` takes the `"skinning"` fallback, keeping separate primitive draws and private joint palettes even when actors share geometry and material.
4. **Unconditional frustum-culling disable on skinned and morph meshes (`scene.ts:1173-1178`)**: `mesh.frustumCulled = !(mesh instanceof SkinnedMesh || mesh.morphTargetInfluences || hasShear(mesh.matrixWorld))` disables frustum culling completely for every animated character in the world, submitting off-screen characters behind the camera to vertex skinning and shadow passes every frame.

# What Changes

- **Per-submesh rigid instancing for multipart models**: Group rigid `Model3D` parts by compatible geometry, resolved material and render state. Each instance uses the part's sampled world transform, including rigid node animation.
- **Heterogeneous multi-geometry batching (`BatchedMesh`)**: Pack compatible static geometries into shared buffers with `perObjectFrustumCulled` and `PhysicalResourceLedger` tracking. A single submission for distinct geometries requires additional backend work on WebGPU and WebGL2 without `WEBGL_multi_draw`.
- **Instanced skinned crowds (shared bone-palette texture + optional VAT)**: Batch compatible `SkinnedMesh` actors sharing geometry, skeleton joint count, and material into a single instanced draw reading per-instance joint matrices from rows of a shared `RGBA32F`/`RGBA16F` bone-palette texture indexed by an instanced `tkSkinRow` attribute, plus optional offline Vertex Animation Texture (VAT) baking for distant rigid/skinned crowds.
- **Conservative bone-envelope & morph-delta frustum bounds**: Precompute spheres per joint binding and maximum displacements per morph target at model load. Update object-local bounds from the sampled pose so Three.js can test them in world space for each view and shadow pass.
- **View-local cutaway grouping**: Share otherwise compatible non-casting placements across inactive cutaway groups after resolving the current camera and destination.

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
