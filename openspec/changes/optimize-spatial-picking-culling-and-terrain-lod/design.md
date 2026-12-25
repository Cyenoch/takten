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

- **Pooled frame snapshots in `pick.ts`**:
  - Maintain a small ring of reusable `FrameSnapshot` pools per displayed `ViewRef` (2 slots: active published + staging; held frozen targets retain their own pinned snapshot until replaced).
  - Store flat reusable `Float32Array` arenas for world matrices (`16 * N`), bone matrices (`16 * totalBones`), instance matrices and instance coverage, growing by power-of-two only on capacity expansion instead of allocating per-mesh `Matrix4` and `Float32Array` objects every frame.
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

### Analytic terrain tangents and continuous vertex morphing (CDLOD)

- **Analytic tangents in `packages/math/src/heightfield.ts`**:
  - From the finite-difference X-slope `tx = (1, dh/dx, 0)` (where `dh/dx = -nx` from `heightfield.ts:58`), orthonormalize against the vertex normal `N` via Gram-Schmidt: `T = normalize(tx - N * dot(N, tx))`, with bitangent sign `w = +1` (right-handed Y-up matching `uv = (px, pz)`). Emit as `Float32Array` `tangents` (`4` floats per vertex) and bind as Three.js `"tangent"` attribute on `Terrain3D` `BufferGeometry` so `USE_TANGENT` skips noisy screen-space `dFdx`/`dFdy` cotangent estimation.
- **Continuous distance vertex morphing on `Terrain3D`**:
  - Add optional `morphStart` / `morphEnd` (or `morphBand: f32(0.25)` fraction of the tile's LOD transition range) on `Terrain3D` (`@takten/graphics3d`, defaulting to `0` when static/no morphing is configured, preserving exact existing tiles).
  - When building a `Terrain3D` tile with `stride` that transitions to `2 * stride`, `heightfieldMesh` computes a per-vertex `tkMorphDelta` (`vec4`: `deltaY`, `deltaNx`, `deltaNy`, `deltaNz`) for interior odd-parity vertices (`((x - x0) / stride) % 2 !== 0 || ((z - z0) / stride) % 2 !== 0`) representing the exact linear difference to the bilinearly interpolated height and normal of its `2 * stride` parent grid, and `0` on perimeter and even-parity vertices (guaranteeing zero cracks along tile boundaries!).
  - In the vertex shader (both WebGL2 `onBeforeCompile` and WebGPU TSL `positionNode`/`normalNode` on `Terrain3D` materials, depth/shadow materials and pick proxies):
    - Compute `float morph = clamp((distance(cameraPos, worldPos) - morphStart) / max(morphEnd - morphStart, 1e-4), 0.0, 1.0);`
    - Displace `transformed.y += tkMorphDelta.x * morph;` and `objectNormal = normalize(objectNormal + tkMorphDelta.yzw * morph);`.
  - When `morph` reaches `1.0`, the `stride` mesh is geometrically identical to the `2 * stride` mesh, so switching tile stride incurs **zero visible pop**!
  - Physical collision (`Heightfield3D` in `@takten/physics3d-rapier`) continues reading the untouched exact `heights` array, preserving bitwise simulation determinism.

## Risks / Trade-offs

- **Pick pool retention with held portrait targets** → Frozen target snapshots detach from the live ring buffer (copying into an owned snapshot only when a frozen target holds its frame) so live ring reuse never mutates a held portrait's pick data.
- **Terrain morphing requires shadow pass and pick pass to use the same camera distance** → Pass the active view's `cameraPosition` uniform into the terrain shadow depth material and pick proxy (just like `Cutaway3D` passes original camera projection in `cutaway.ts:175`), keeping shadows and picking 100% locked to the displayed morphed elevation.
- **Extra 4-float tangent + 4-float morph attribute memory on terrain tiles** → Tangent is 16 bytes/vertex (only on terrain tiles) and `tkMorphDelta` is allocated only on tiles configured with LOD morphing (`morphBand > 0`).

## Migration Plan

1. Refactor `pick.ts` to pooled staging buffers + single-draw instanced `tkPickId` picking + custom shader mask propagation; verify with allocation counter unit tests and 500-instance + custom-mask picking checks.
2. Update `visibility.ts` to accept opaque textured walls (checking `SurfaceOverride3D.opacity` too) and eliminate per-frame scratch allocations; verify with textured-room portal culling tests.
3. Add analytic `tangents` and optional `morphDeltas` to `heightfieldMesh` (`@takten/math`), add versioned `Terrain3D.morphBand` (`@takten/graphics3d`), wire WebGL2/WebGPU terrain vertex morphing across color/shadow/pick passes, and qualify seamless LOD transitions and zero collision drift.
