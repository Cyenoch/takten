# Design

## Context

See `proposal.md` for motivation. Verified bottlenecks in the current codebase:

- `packages/backends/render-pixi/src/three/pick.ts:100-198` (`sample()`) runs on every rendered 3D view frame via `SpatialFrame.draw()` -> `picker.stage()`, allocating `matrixWorld.clone()`, per-bone `bone.matrixWorld.clone()` arrays and `new Float32Array(...)` copies of every `InstancedMesh` buffer even when no pick occurs.
- `pick.ts:231-280` (`buildSelection()`) expands each `InstancedMesh` into `count` separate `new Mesh(...)` proxies and `count` separate `MeshLambertMaterial` instances, and drops custom `@spatial` shader discard masks because `idMaterial()` only reads `map` and `alphaMap`.
- `packages/backends/render-pixi/src/three/visibility.ts:137-146` rejects any wall with `material.texture || material.normalMap || material.emissiveMap` even when `material.alphaMode === "opaque"`, and lines `96-159` allocate fresh `Matrix4`, `Box3` and `Vector3` objects per zone/wall every frame.
- `packages/math/src/heightfield.ts` computes `positions`, `normals`, `uv` and `indices` with crack-free perimeter fan stitching for arbitrary `stride`, but emits no `tangent` attribute and provides no coarse-level vertex morph targets for smooth LOD transitions.

## Goals / Non-Goals

**Goals:**

- Eliminate per-frame GC allocation churn in `SpatialPicker.stage()` and keep instanced picking single-draw via a per-instance ID attribute, while honoring custom `@spatial` masked coverage.
- Allow opaque textured walls to occlude `Interior3D` zones and remove per-frame math allocations in `visibility.ts`.
- Add analytic orthonormal vertex tangents to `heightfieldMesh` and smooth continuous distance-dependent vertex morphing (CDLOD-style morphing) to `Terrain3D` across WebGL2 and WebGPU.

**Non-Goals:**

- GPU indirect culling / Hi-Z occlusion queries.
- Modifying `Heightfield3D` physical collision geometry or simulation Arena state.

## Decisions

### Pooled low-allocation pick staging and instanced ID rendering

- Capture the first displayed picture by default. A game can set `pixiRender({ spatialPicking: false })` to skip display snapshots and implicit selection warmup. Explicit model pass requests still apply. Suncrest enables picking in development builds for the viewport, editor Play and the Web play host.
- Each display can reuse the previous picture's numeric storage after its last reader releases it. Keep world and joint transforms at Three's original precision and instance data at attribute precision. Reuse capacity for a stable view. Resource pins, camera snapshots and publication belong to the picture.
- **Single-draw instanced picking**:
  - Instead of looping `for (let i = 0; i < count; i++) new Mesh(...)` in `buildSelection()`, attach a single `InstancedBufferAttribute` `tkPickId` (`vec3`, normalized RGB of each instance's 24-bit entity ID) + existing `instanceMatrix` and optional `tkCoverage` onto a pooled `InstancedMesh` proxy using one shared instanced ID material (GLSL `onBeforeCompile` / WGSL TSL node outputting `vTkPickId` directly).
  - For custom `@spatial` surfaces with `alphaMode === "mask"` or `"hash"` (or explicit discard), reuse the surface program's fragment alpha/discard test with an ID-output override rather than substituting a plain `MeshLambertMaterial`, so displayed picks pass cleanly through custom cutout holes.

### Textured opaque wall occlusion and scratch-pooled `visibility.ts`

- In `packages/backends/render-pixi/src/three/visibility.ts:137-147`:
  - Remove the overly restrictive `material.texture || material.normalMap || material.emissiveMap` bailout. A `Primitive3D` box wall qualifies as a proven opaque occluder whenever:
    - `material.alphaMode === "opaque"` (strictly excludes `"mask"`, `"hash"`, `"blend"`),
    - `material.side !== "back"`,
    - `material.opacity >= 1` (respecting any `SurfaceOverride3D` opacity override!),
    - `!custom(wall)` (or custom shader is explicitly `@spatial opaque` with no discard/cutaway), and no `Cutaway3D` / `VisibilityRange3D`.
  - Hoist module-scoped scratch `_matA`, `_matB`, `_matInv`, `_boxA`, `_boxB`, `_vecA`, `_vecB` inside `visibility.ts` and `scene.ts#select()` so interior culling and chunk bounds testing allocate zero temporary math objects per frame.

### Analytic terrain tangents and continuous vertex morphing

- Keep `heightfieldMesh` as the geometry source. For Y-up, XZ-mapped ground, the unit tangent is `normalize(1, dh/dx, 0)`. It is orthogonal to `N = normalize(-dh/dx, 1, -dh/dz)`. The handedness is **-1** because `cross(+Y, +X)` points toward -Z. Supply this frame to normal-mapped surfaces on both backends.
- Add a versioned `Terrain3D.morphBand` fraction in [0, 1]. Zero keeps a fixed stride. When enabled, use the nearest world bounds, the view's actual projection and raster dimensions, `VisibilityRange3D.minimumDistance` and its pixel `tolerance` (defaults 0 m and 1 px). A narrower field of view or larger raster refines the tile. Orthographic views use projected scale. The band leads up to each reduction, keeps nearby geometry exact and allows a stateless choice per view. Managed terrain has known bounds because the surface entry only shades fragments.
- Preserve every original perimeter vertex. Reduce only an aligned rectangular interior by doubling its stride, retaining a surrounding strip including partial cells. Interpolate odd vertices at the midpoint of the parent edge or **01–10 diagonal**, including normals. Bilinear interpolation gives the wrong height on a non-planar cell. Retain the strip's shared midpoints on the coarser boundary and triangulate the resulting coplanar fans. The finer triangles subdivide the same planes at full influence. Use the maximum vertical change per step to bound cumulative error. Collision, navigation and the authored source samples stay exact.
- Use Three's built-in relative position and normal morph targets. Zero displacement keeps perimeter coordinates and normals bit-identical for any weight. Select one geometry and one influence on the mesh per prepared view, before all draws. Standard depth and shadow materials and displayed pick snapshots already consume the mesh targets. Keep the same geometry and weight across a view's passes. Share immutable levels through the tile cache and dispose their buffers together.
- Three WebGPU includes the morph attribute IDs in the geometry cache key. Switching separate sets rebuilt render objects on every zoom. Merge each tile's level buffers with Three's geometry utilities and expose immutable index ranges to every pass, including previously displayed picks. The GPU ledger counts shared storage once. WebGL2 caches a separate morph texture per geometry, so it keeps compact buffers for each level.
- Alternatives checked: Three r188 `LOD` switches objects by distance and cannot build stitched meshes or bound height error. [Martini](https://github.com/mapbox/martini/blob/main/index.js) requires square 2^n+1 grids. [meshoptimizer](https://github.com/zeux/meshoptimizer/blob/master/js/meshopt_simplifier.d.ts) can lock borders but its JS simplifier returns indices and error, without the nested grid or the fine-to-coarse interpolation map. [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh) accelerates queries and does not generate terrain levels. Reuse Three morph support and the existing heightfield triangulator.

## Risks / Trade-offs

- A named target keeps its own published picture while held. A read or queued intent pins its picture across later frames. Only unreferenced storage can become the display's spare.
- **View-dependent geometry** → Snapshot the selected geometry and influence for displayed picks, including retained targets. Verify depth and shadow agreement on WebGL2 and WebGPU while another view uses a different detail level.
- **Terrain memory and draw cost** → Morph buffers and additional indices belong only to opted-in tiles. Measure construction, memory and submitted triangles on rectangular and mixed-stride tiles. Stop when a reduction no longer saves triangles.

## Migration Plan

1. Refactor `pick.ts` to pooled staging buffers + single-draw instanced `tkPickId` picking + custom shader mask propagation; verify with allocation counter unit tests and 500-instance + custom-mask picking checks.
2. Update `visibility.ts` to accept opaque textured walls (checking `SurfaceOverride3D.opacity` too) and eliminate per-frame scratch allocations; verify with textured-room portal culling tests.
3. Add analytic `tangents` and optional nested levels to the heightfield builder (`@takten/math`), add versioned `Terrain3D.morphBand` (`@takten/graphics3d`), wire WebGL2/WebGPU terrain vertex morphing across color/shadow/pick passes, and qualify seamless LOD transitions and zero collision drift.
