# Design: Two-Phase Hi-Z GPU Occlusion Culling and Shadow-Caster Culling

## Context

`packages/backends/render-pixi/src/three/visibility.ts` provides conservative portal culling strictly for `Interior3D` boxes with rectangular `Opening3D` faces. Outdoor vistas, hilly terrain, and large architecture receive zero occlusion culling. Meanwhile, `add-spatial-contact-shadows-hiz-ssr-smaa-and-camera-optics` already builds a conservative Hi-Z depth pyramid from the single-pass opaque depth buffer.

## Goals / Non-Goals

- **Goals**:
  - Eliminate outdoor overdraw and vertex work via two-phase zero-popping Hi-Z GPU occlusion culling on WebGPU (`drawIndexedIndirect`).
  - Provide a stall-free conservative occlusion path on WebGL2.
  - Cull irrelevant shadow casters via receiver-extruded shadow hull intersection.
- **Non-Goals**:
  - Per-triangle meshlet culling or modifying `Interior3D` portal contracts.

## Architecture & Decisions

### 1. Two-Phase Hi-Z GPU Occlusion Culling (WebGPU)

- Applies to opaque `BatchedMesh` instances, chunked static meshes, and large `InstancedMesh` batches (`occlusionCulling: "auto" | "off"` on view options; active on `medium`/`high` WebGPU views).
- Persistent per-view GPU buffers (tracked in `PhysicalResourceLedger`):
  - `boundsBuffer`: array of world AABBs `(min.xyz, max.xyz)` + mesh/instance metadata.
  - `visibilityHistory`: bitset (`array<u32>`) recording which objects passed occlusion on the previous frame (cleared to all-1 on first frame or view reset).
  - `indirectArgsPhase1`, `indirectArgsPhase2`: `DrawIndexedIndirect` command buffers + `atomic<u32>` compacted instance counts.
- **Frame execution**:
  1. **Phase 1 Cull Compute**: For every object in `boundsBuffer`: frustum-cull against current 6 planes; if inside frustum AND `visibilityHistory[id] == 1`, append to `indirectArgsPhase1`.
  2. **Phase 1 Opaque Draw**: Rasterize `indirectArgsPhase1` into `picture.opaque` (color + depth).
  3. **Hi-Z Build Compute**: Downsample `picture.opaque.depthTexture` into the conservative Hi-Z mip pyramid (NOTE: for occlusion culling, we need the **farthest** conservative depth in each 2x2 cell — i.e., `max` for standard-Z `[0..1]`, `min` for reversed-Z `[1..0]`! If SSR also needs nearest depth, pack `(minZ, maxZ)` into an `RG32F` Hi-Z pyramid in a SINGLE pass so BOTH SSR raymarching AND occlusion culling share one exact pyramid!).
  4. **Phase 2 Cull Compute**: For every object in `boundsBuffer` inside frustum:
     - Project all 8 AABB corners by `viewProjection`. If any corner has `clip.w <= 0` or intersects near plane, mark visible immediately.
     - Compute NDC rect `[minX, maxX] x [minY, maxY]` and nearest AABB depth `zNear` (`min(z)` standard-Z, `max(z)` reversed-Z).
     - Pick mip `L = clamp(ceil(log2(max(pxW, pxH))) - 1, 0, maxMip)` so the rect covers at most `2x2` texels.
     - Fetch the 4 covering Hi-Z farthest-depth texels -> take farthest `hizDepth` (`max` standard-Z, `min` reversed-Z).
     - Object is visible iff `zNear <= hizDepth + eps` (standard-Z) or `zNear >= hizDepth - eps` (reversed-Z).
     - Write updated bit to `visibilityHistory[id]`. If visible AND NOT drawn in Phase 1, append to `indirectArgsPhase2`!
  5. **Phase 2 Opaque Draw**: Rasterize `indirectArgsPhase2` into `picture.opaque` (`loadOp: "load"`). Rebuild Hi-Z only if Phase 2 drew occluders and SSR is also enabled.

### 2. Zero-Stall Conservative WebGL2 Fallback

- WebGL2 lacks GPU compute `drawIndexedIndirect`. Provide two clean non-blocking options selectable by capability/scene scale:
  - **Coarse Software Masked Hi-Z Rasterizer (default for tagged large occluders / terrain tiles)**: Rasterize simplified convex/box occluder hulls (terrain tiles + tagged `occluder: true` walls/buildings, capped at <= 512 triangles) into a tiny `128 x 72` CPU `Float32Array` depth pyramid (`~0.15 ms` in typed-array loops, zero GC) and test chunk/mesh AABBs before Three.js submission! Guarantees **zero 1-frame lag, zero camera-cut popping, and zero WebGL pipeline stalls**!
  - Optional async `EXT_occlusion_query` / WebGL2 `ANY_SAMPLES_PASSED_CONSERVATIVE` only as an auxiliary check for non-occluder hero chunks, strictly using `getQueryParameter(QUERY_RESULT_AVAILABLE)` without ever blocking, and clearing history on camera jumps.

### 3. Shadow-Caster Receiver-Extruded Culling (`lights.ts`, `scene.ts`)

- For directional shadow cascades, compute the 8 world corners of the visible camera frustum slice clamped to the cascade split `[near_i, far_i]` (or tight AABB of visible receivers inside that split).
- Transform those corners into light view space -> `[minX, maxX] x [minY, maxY]` defines the exact XY projection window of casters that can possibly throw a shadow onto any visible pixel, while extending `maxZ` toward the light source by the caster pancake margin (`add-cascaded-and-local-spatial-shadows`).
- Skip any shadow caster whose light-space bounding sphere falls outside `[minX..maxX, minY..maxY]` or behind `minZ` (downstream of all visible receivers).

## Risks / Trade-offs

- **Packing `(minZ, maxZ)` into `RG32F` Hi-Z pyramid**: Combining nearest-Z (for Hi-Z SSR tracing) and farthest-Z (for Hi-Z occlusion culling) into one `RG32F` pyramid costs 1 extra channel while eliminating duplicate Hi-Z downsample passes. When only one consumer is active, allocate `R32F` to halve bandwidth.
- **Displaced vertices / skinned meshes**: Expand AABBs conservatively by `binding.displacement` or bone-envelope radii (`scale-spatial-batching-multipart-batchedmesh-and-skinned-crowds`) before Hi-Z projection so animated/displaced meshes never falsely self-cull.
