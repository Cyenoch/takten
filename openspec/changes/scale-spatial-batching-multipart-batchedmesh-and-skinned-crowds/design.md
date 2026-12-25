# Design: Scaling Spatial Batching — Multipart Instancing, BatchedMesh, and Skinned Crowds

## Context

In `packages/backends/render-pixi/src/three/scene.ts:1172-1188` and `instances.ts:125-206`:

1. `single` is set to `undefined` whenever `parts.length !== 1`, preventing instancing of any multi-material or multi-primitive static model.
2. `Instances` groups exclusively by `mesh.geometry.id`, so distinct geometries sharing a material never combine.
3. `SkinnedMesh` unconditionally returns `"skinning"` fallback, emitting 1 draw call per character.
4. `scene.ts:1173-1178` sets `mesh.frustumCulled = false` for every `SkinnedMesh` and morph mesh, eliminating frustum culling on all animated actors.

## Goals / Non-Goals

- **Goals**:
  - Instance every rigid submesh of multipart models automatically.
  - Batch heterogeneous static geometries sharing a material via Three.js `0.188.0` `BatchedMesh`.
  - Instance compatible `SkinnedMesh` crowds via a shared bone-palette texture (plus opt-in offline VAT).
  - Re-enable accurate frustum culling for `SkinnedMesh` and morph meshes using tight bone-envelope / morph-delta spheres.
- **Non-Goals**:
  - Hardware mesh shaders / Nanite-style virtualized geometry.
  - Dynamic runtime skeletal retargeting.

## Architecture & Decisions

### 1. Per-Submesh Rigid Instancing (`scene.ts`, `instances.ts`)

- Remove the `parts.length === 1` gate in `scene.ts:1179-1182` for rigid models (no active per-node pose animation that varies local child matrices across instances, or even better: since `mesh.matrixWorld` already bakes the entity root transform * child local transform after `root.updateMatrixWorld(true)`, EVERY rigid static submesh `part.mesh` can be submitted individually to `Instances.add(entity, subDraw, part.mesh, draws)`!).
- Wait: verify `SurfaceOverride3D` and `Surface3D` slot overrides on multipart models:
  - Each submesh already has its own resolved `part.mesh.material` and `part.mesh.geometry`.
  - Compatibility key `(mark, geometry.id, materialLayoutOrId, layer, layers.mask, castShadow, receiveShadow)` groups identical submeshes across all rigid model instances seamlessly.
  - Preserve per-instance `entity` attribution inside `batch.userData.entities` so GPU picking (`pick.ts` + `optimize-spatial-picking-culling-and-terrain-lod`) maps every instanced submesh pixel back to the owning entity ID!

### 2. Heterogeneous Multi-Geometry `BatchedMesh` (`instances.ts`, `scene.ts`)

- Add a `BatchedMesh` tier in `packages/backends/render-pixi/src/three/` for opaque static meshes that did NOT coalesce into an `InstancedMesh` (e.g., singleton distinct geometries sharing an identical material and vertex attribute signature `[position, normal, uv, tangent?, color?]`, index width, and `renderFlags`).
- Pool sizing & lifecycle:
  - Group eligible singletons by `(materialLayoutOrId, attributeSignature, mark, layer, castShadow, receiveShadow)`. Activate `BatchedMesh` when `>= 2` distinct geometries share a group.
  - Allocate a `BatchedMesh(maxInstanceCount, maxVertexCount, maxIndexCount, material)` with power-of-two capacity hysteresis (matching `Instances` 120-frame shrink rule) and `perObjectFrustumCulled = true`.
  - Cache `geometry -> geometryId` registration within the `BatchedMesh` so static geometries upload once and only per-instance matrices/colors update when dirty.
  - Track GPU buffer bytes (`_matricesTexture`, geometry vertex/index buffers, color texture) in `PhysicalResourceLedger` and emit unified `BatchStats` entries.
  - Verify `BatchedMesh` compatibility with both WebGL2 (`EXT_multi_draw_indirect` when supported, sequential multi-draw fallback inside Three.js `0.188.0`) and WebGPU (`WebGPURenderer` native `BatchedMesh` support).

### 3. Instanced Skinned Crowds (`SkinnedInstances`) & Optional VAT

- Group visible `SkinnedMesh` parts by `(geometry.id, material.id, skeleton.bones.length, layer, castShadow, receiveShadow, mark)` when `count >= 2` and `boneCount * 4 <= maxTextureWidth`.
- **Shared Bone-Palette Texture**:
  - Dimensions: `width = boneCount * 4` texels (4 `vec4` columns per 4x4 bone matrix), `height = nextPow2(count)` (clamped to `min(maxTextureSize, 1024)`; overflow opens a second batch).
  - Format: `RGBAFloat` (`FloatType`) when supported (`MAX_VERTEX_TEXTURE_IMAGE_UNITS > 0` and float texture supported); fallback to individual `SkinnedMesh` draws when vertex texture fetch is unavailable.
  - Per frame, write each actor's `skeleton.boneMatrices` (already computed by `skeleton.update()` into a flat `Float32Array(boneCount * 16)`) into row `instanceIndex` of the palette `DataTexture` using dirty-row tracking / partial sub-image update.
  - Attach `tkSkinRow` (`InstancedBufferAttribute`, 1 float/int per instance) to the instanced geometry.
- **Shader Injection**:
  - **WebGL2**: isolated per-material `onBeforeCompile` (keyed by `+ "/instancedSkin"`) replacing `getBoneMatrix(i)` to sample `texelFetch(tkBonePalette, ivec2(i * 4 + col, int(tkSkinRow)), 0)` for columns `0..3` — identical math to Three.js's built-in `boneTexture` skinning, applied consistently to main color, `customDepthMaterial` (shadows), and pick proxy materials.
  - **WebGPU**: TSL `skinningNode` reading `textureLoad(tkBonePalette, ivec2(boneIndex * 4 + col, int(tkSkinRow)))` across color, shadow, and pick materials.
- **Optional VAT (Vertex Animation Texture) Mode**:
  - For distant crowd LODs (`VisibilityRange3D`), allow an offline `@takten/media` bake exporting clip frames into an `RGBA16F` position+normal delta texture (normalized by clip AABB min/max) driven by per-instance `(clipRow, normalizedTime)` attributes — collapsing animated crowds to pure vertex-fetch rigid instancing with zero CPU skeleton updates.

### 4. Tight Bone-Envelope & Morph-Delta Frustum Bounds (`modelLoader.ts`, `scene.ts`)

- At model load time (`modelLoader.ts` / `models.ts`), compute and cache once per `SkinnedMesh` geometry:
  - For each joint `j`, scan all vertices with non-zero weight on joint `j`, transform each vertex into joint `j`'s bind space via `inverseBindMatrices[j]`, and compute the minimal enclosing bind-space sphere `(center_j, radius_j)` (only for joints that influence at least one vertex).
  - For each morph target attribute `m`, compute the maximum Euclidean vertex delta `maxDelta_m = max_v ||delta_m(v)||`.
- Per frame (after `skeleton.update()` / `applyPose()`):
  - For a `SkinnedMesh`, transform each active joint's cached `(center_j, radius_j)` by `bone.matrixWorld` (scaling radius by max column scale of `bone.matrixWorld`) and merge into a scratch `Box3`/`Sphere` -> store in `mesh.boundingSphere` and keep `mesh.frustumCulled = true`!
  - For a morph mesh, expand the base geometry's `boundingSphere.radius` by `sum_m(|weight_m| * maxDelta_m)` and keep `mesh.frustumCulled = true`!
  - Only keep `frustumCulled = false` when `hasShear(mesh.matrixWorld)` or an unbounded custom vertex displacement shader is active.

## Risks / Trade-offs

- **Dynamic `BatchedMesh` churn**: Packing frequently spawning/despawning geometries into `BatchedMesh` triggers buffer fragmentation. Restrict automatic `BatchedMesh` admission to stable static geometries (resident for `>= 2` frames or marked static/chunked) and reserve geometric defragmentation for capacity reallocations.
- **WebGL2 `texelFetch` row precision**: Always index `tkBonePalette` using integer `texelFetch(tkBonePalette, ivec2(...), 0)` (not normalized float UV lookup) so `fp16` precision limits never sample the wrong bone row even with 512+ instanced actors.
- **Skinned bone-envelope compute cost**: Scanning vertices happens ONCE at model load (O(V)), and per-frame updates iterate only over active joints (~20–60 bones per actor, O(B)), using zero-allocation module-level scratch vectors/spheres.
