# Tasks

## 1. Single-pass opaque rendering with GPU snapshot copy

- [ ] 1.1 Refactor `packages/backends/render-pixi/src/three/device.ts` (and `deviceGL.ts` / `deviceGPU.ts`) to partition opaque vs translucent rendering cleanly, render opaque/masked/hashed geometry once into `picture.linear`, and populate `picture.opaque` color and depth via GPU copy/resolve only when consumers require it. Verify draw-call reduction (1 opaque pass instead of 2) and visual parity in `spatial-lenses` and soft-particle/volume tests (“Opaque scene with soft particles and refraction lenses”).

## 2. WebGPU atmosphere and decal normal parity with zero-churn uniforms

- [ ] 2.1 Implement `AtmosphereGPU` TSL/WGSL node parity in `three/deviceGPU.ts` and `three/scene.ts` covering analytical exponential height fog, distance start, additive attenuation, horizon sky-cubemap blending and directional shadow fade, removing the `FogExp2` shortcut. Verify WebGL2-vs-WebGPU pixel parity on a valley scene with height fog, rotated sky and additive beams (“Height fog, horizon blend and normal-mapped decals across backends”).
- [ ] 2.2 Implement `Decal3D` normal-map perturbation (`normalNode`) in `three/deviceGPU.ts#installDecalsGPU` and allow lit WebGPU receivers in `three/viewMaterials.ts`. Remove `(start, count)` decal range indices from `ViewMaterials` cache keys and update decal range uniforms in place. Verify WebGL2/WebGPU normal-mapped decal parity and zero mid-frame material clones/recompiles across 20 spawning and expiring decals (“Spawning and expiring footprints on terrain”).

## 3. Capability-gated reversed-Z depth precision

- [ ] 3.1 Probe `reversedDepth` in `packages/backends/render-pixi/src/gpuCaps.ts` (native on WebGPU; `EXT_clip_control` + `DEPTH_COMPONENT32F` on WebGL2), enable Three.js `reversedDepthBuffer` when supported, and unify clip-space depth reconstruction across `decals.ts`, `cutaway.ts`, `deviceGL.ts` (`depthGap`), `deviceGPU.ts` and `fields/volume.ts` (including reversed inequality direction in cutaway tests). Verify distant coplanar geometry and depth-effect parity under both standard and reversed-Z conventions (“Distant coplanar surfaces and depth reconstruction across depth modes”, “Reversed-Z and standard-depth shader parity”).

## 4. End-to-end qualification

- [ ] 4.1 Run `bun run check`, `bun run test`, WebGL2-vs-WebGPU `--compare` pixel suites (`bun packages/backends/render-pixi/pixels/run.ts --compare`), and `openspec validate --all --strict --no-interactive`.

## Workflow follow-up

- Archive the change with `openspec archive unify-spatial-pipeline-parity-and-single-pass-opaque` after implementation and review pass all gates.
