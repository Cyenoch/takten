> `deliver-spatial-lighting` owns cluster selection and irradiance probes on all three renderers. The rectangular area light remains a separate proposal.

## 1. Clustered Forward+ Local Light Culling

- [ ] 1.1 Implement logarithmic-depth `16x9x24` frustum cluster culling in `packages/backends/render-pixi/src/three/` with zero-allocation CPU projected-bounds cluster assignment (`tkLightData`, `tkClusterGrid`, `tkLightIndices`) for WebGL2 and compute-shader cluster assignment (`storage` + `atomicAdd`) for WebGPU.
- [ ] 1.2 Integrate Clustered Forward+ fragment shading (`precision highp float;` GLSL `RE_Direct_Physical` injection on WebGL2 and TSL clustered light node on WebGPU), composing cleanly with shadow-casting local lights and bypassing cluster overhead when active local lights `<= 8` or on `low` tier.
- [ ] 1.3 Add parity and load tests verifying 64–256 local lights illuminate accurately across standard-Z and reversed-Z without `omittedLights`, boundary clamping produces zero `NaN`, and `low` tier degrades cleanly.

## 2. Rectangular Area Lights (`RectAreaLight` LTC)

- [ ] 2.1 Extend `Light3D` in `packages/features/graphics3d/src/components.ts` with `kind: "rectArea"`, `width`, and `height`, initialize Three.js `RectAreaLightUniformsLib` (WebGL2) and `RectAreaLightTexturesLib` (WebGPU), and enforce deterministic tier budgets and positive-dimension validation in `lights.ts` and `scene.ts`; regenerate docs (`bun run docs`).
- [ ] 2.2 Add WebGL2/WebGPU pixel tests verifying rectangular specular elongation across roughness levels and explicit error reporting for non-positive dimensions.

## 3. 3D Light Probe Irradiance Volumes (`LightProbeVolume3D`)

- [ ] 3.1 Define `LightProbeVolume3D` in `packages/features/graphics3d/src/components.ts`, binary L2 SH volume loader/validation in `packages/core/assets`, and deterministic offline bake helper in `packages/tools/media`.
- [ ] 3.2 Implement `RGBA16F` SH volume upload, normal-biased visibility-weighted 8-corner L2 SH evaluation (`max(irradiance, 0.0)` ringing clamp) across WebGL2 and WebGPU, and non-double-counting exclusion for lightmapped surfaces.
- [ ] 3.3 Add integration tests verifying smooth dynamic-actor irradiance transitions across rooms, anti-leakage behavior near thin walls, and `bun run check` + `bun run test` passing.
