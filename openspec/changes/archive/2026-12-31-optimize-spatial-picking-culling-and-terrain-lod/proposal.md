# Proposal

## Why

Three runtime hot paths in Takten's 3D scene and terrain presentation carry avoidable CPU allocation overhead, over-conservative culling or visual LOD artifacts:

1. `SpatialPicker.stage()` deep-clones every visible mesh's `Matrix4`, every `SkinnedMesh` bone matrix array and every `InstancedMesh` buffer on every single frame—even when no pick request is issued—and `buildSelection()` explodes each `InstancedMesh` into individual `Mesh` and `MeshLambertMaterial` draw calls while dropping custom `@spatial` shader alpha-cutoff masks.
2. `interiors()` in `visibility.ts` disqualifies any opaque wall carrying a `texture`, `normalMap` or `emissiveMap` from occluding interior zones—preventing real textured buildings from participating in portal culling—and allocates temporary `Matrix4`, `Box3` and `Vector3` objects per zone and wall every frame.
3. `heightfieldMesh` omits analytic vertex tangents (forcing coarse normal-mapped terrain triangles onto noisy screen-space cotangent derivatives), and discrete `Terrain3D.stride` switches pop visibly across LOD boundaries.

## What Changes

- Re-architect `SpatialPicker` to use pooled, reusable typed-array snapshots on pick-free frames (near-zero per-frame heap allocation), render instanced picks in a single instanced draw call using a per-instance encoded ID attribute (`tkPickId`) and shared ID material, and honor custom `@spatial` masked/discard coverage during displayed picking.
- Allow proven opaque textured walls (`alphaMode === "opaque"`, valid facing, non-cutaway, opaque surface shader) to participate in interior occlusion culling in `visibility.ts`, and replace per-frame matrix/box/vector allocations in `interiors()` and `select()` with reusable scratch buffers.
- Emit analytic orthonormal `tangent` (`vec4`) vertex attributes from `heightfieldMesh` and add continuous distance-dependent vertex morphing for `Terrain3D` stride transitions so interior vertices smoothly blend toward their coarser triangle's height and normal across a configurable projected-error band while keeping tile perimeters crack-free and collision heightfields exact.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Specify low-allocation pick staging, instanced GPU picking with custom shader mask fidelity, opaque textured wall interior occlusion, and seamless morphing `Terrain3D` LOD transitions with analytic tangents.
- `system-rendering-shaders` — Specify instanced ID-attribute picking shaders and continuous terrain vertex morphing across WebGL2 and WebGPU.

## Impact

Updates `@takten/math` (`heightfieldMesh` analytic tangents and optional nested terrain levels), `@takten/graphics3d` (`Terrain3D` morph band authoring controls with migration), and `@takten/render-pixi` (`three/pick.ts`, `three/visibility.ts`, `three/scene.ts`, `three/deviceGL.ts`, `three/deviceGPU.ts` and tests/benchmarks). Preserves exact deterministic heightfield collision geometry and simulation hashes; excludes 3D code from 2D-only builds.

## Non-Goals

Automatic mesh decimation for arbitrary glTF models, GPU-driven indirect culling (Hi-Z), ray-cast physics picking or changing `Heightfield3D` physical collision triangles.
