# Design: Scaling Spatial Batching — Multipart Instancing, BatchedMesh, and Skinned Crowds

## Context

At `f9eeda6f`, `SpatialScene` passed only single-part, unposed rigid models to `Instances`. Skinned and morphed meshes bypassed frustum culling. The first stage addresses these two costs. Distinct geometry buffers and private skin palettes remain separate work items.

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

Resolve the pose, detail level and material slots before grouping. Each rigid child contributes its sampled `matrixWorld`, so copies can use different playheads. Within one World and pass, match geometry, resolved material, texture dependencies, layer, color or shadow mask, shadow flags and cutaway state. A replacement texture can withhold the whole model while it is pending or is the active destination.

Resolve the cutaway focus and visible decal receiver masks once per view before selecting ranged placements. A non-casting placement outside those masks can share an inactive group's batch with an unmarked placement. Test eligible meshes against the view frustum before joining their bounds across rooms. Keep the original partition for potential decal receivers because the batch bounds determine projection overlap, normal-map support and sampler usage. Preserve the authored mark for other views, held picks and room visibility. Keep shadow casters partitioned by their authored groups so that merging distant buildings cannot enlarge the bounds tested against each shadow cascade. Batches shared across cameras also keep their original partition.

Transparent, skinned, morphed, imported instanced, grouped-material, programmed, reflected, singular and sheared parts retain individual submission. Keep one root in the draw list for any remaining parts. Clear only batched meshes' layer masks so a visible child of a batched parent can still draw. Restore masks on the next sample or view selection. The instance-to-entity array and retained model source give held pictures stable transforms, owners and source lifetimes.

Count each fallback mesh separately. Three.js r188 reports shadow draws through `onAfterShadow` on WebGL2 and also through `onAfterRender` on WebGPU. Charge each submission and its pending uploads once. Dispose the mesh before detaching borrowed attributes so the WebGPU render object releases its geometry listener. Then detach the shared index and attributes and dispose the private coverage geometry.

### 2. Heterogeneous Multi-Geometry `BatchedMesh` (`instances.ts`, `scene.ts`)

- Add a `BatchedMesh` tier in `packages/backends/render-pixi/src/three/` for opaque static meshes that did NOT coalesce into an `InstancedMesh` (e.g., singleton distinct geometries sharing an identical material and vertex attribute signature `[position, normal, uv, tangent?, color?]`, index width, and `renderFlags`).
- Pool sizing & lifecycle:
  - Group eligible singletons by `(materialLayoutOrId, attributeSignature, mark, layer, castShadow, receiveShadow)`. Activate `BatchedMesh` when `>= 2` distinct geometries share a group.
  - Allocate a `BatchedMesh(maxInstanceCount, maxVertexCount, maxIndexCount, material)` with power-of-two capacity hysteresis (matching `Instances` 120-frame shrink rule) and `perObjectFrustumCulled = true`.
  - Cache `geometry -> geometryId` registration within the `BatchedMesh` so static geometries upload once and only per-instance matrices/colors update when dirty.
  - Track GPU buffer bytes (`_matricesTexture`, geometry vertex/index buffers, color texture) in `PhysicalResourceLedger` and emit unified `BatchStats` entries.
  - Verify submissions per backend. Three.js r188 `WebGLRenderer` uses `WEBGL_multi_draw` when available and loops over ranges otherwise. `WebGPUBackend` emits a separate `drawIndexed` or `draw` per merged range. The single-submission requirement for distinct geometries remains open.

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

At load time, transform each influenced vertex into joint space using `boneInverse * bindMatrix`. Keep a sphere per used joint and the maximum vector length per relative position target. Share this data across clones of one source mesh binding. Different skin bindings can share geometry.

After sampling the pose and updating world matrices, compute `sum(abs(weight) * maxDelta)`. Expand a morph-only mesh's rest sphere by this amount. For a skin, scale the expansion into each joint's bind space, transform the expanded sphere by `bindMatrixInverse * bone.matrixWorld` and union the results. Normalized nonnegative skin weights place each blended vertex inside the enclosing sphere. Both transforms use the square root of the largest absolute row sum of the Gram matrix as a conservative scale bound under nonuniform scale and shear.

Store the live sphere and box on each clone in mesh-local space. Three's frustum and box queries apply the world matrix once. Under world shear, keep the transformed box for range selection and skip Three's maximum-column sphere test. A camera may omit color while retaining a caster within `shadowFar`. Dormant clones retain their private skeletons in the residency budget outside the live scene.

### Stage 1 verification

WebKit WebGL2 and WebGPU rendered 100 nested three-part models in three model draws per camera. All 300 sampled centers and the entire RGB image matched the unbatched reference. A single middle-slot override left 299 instances. The same scene checks nested picks, held targets, layer changes, reused entity slots and shadow-only draws. The animated Fox stays pickable across the frustum edge and submits zero palette uploads when both cameras look away.

The Suncrest snapshot used seed 42 and 1280 × 720 with matching simulation hashes at steps 12, 26, 226, 262, 432 and 592. The carrier view dropped from 128 to 94 draws. The pre-landing view dropped from 92 to 30 draws, 507,677 to 119,933 submitted triangles and 32 to one palette upload. All six images matched the bounds-only run exactly. Between the shared-workspace baseline and final runs, 13 pixels in total differed by at most one 8-bit channel level.

## Risks / Trade-offs

- **Dynamic `BatchedMesh` churn**: Packing frequently spawning/despawning geometries into `BatchedMesh` triggers buffer fragmentation. Restrict automatic `BatchedMesh` admission to stable static geometries (resident for `>= 2` frames or marked static/chunked) and reserve geometric defragmentation for capacity reallocations.
- **WebGL2 `texelFetch` row precision**: Always index `tkBonePalette` using integer `texelFetch(tkBonePalette, ivec2(...), 0)` (not normalized float UV lookup) so `fp16` precision limits never sample the wrong bone row even with 512+ instanced actors.
- **Pose bounds** take one source scan per binding and position target at load time. Each frame visits only active joints and target weights, reusing scratch vectors, a matrix and a sphere.
