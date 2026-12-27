## 1. Binding Contracts & Pooled Instanced Blended Particles

- [ ] 1.1 Extend 3D particle binding types and validators in `packages/features/graphics3d/src/particles.ts` with `softDepthRange`, `billboardMode`, `stretchScale`, `minLength`, flipbook fields (`flipbookCols`, `flipbookRows`, `flipbookFrame`, `flipbookBlend`, `flowMap`, `flowStrength`), centerline ribbon `width`, and wrap/forward-scatter lit smoke options.
  - Depth, velocity, sheet animation and centerline bindings are implemented. Flow and directional smoke shading remain open.
- [ ] 1.2 Refactor `packages/backends/render-pixi/src/three/particleOutputs.ts` to render standard blended `billboard`, `quad`, and `mesh` bindings via pooled per-emitter `InstancedMesh` buffers with per-instance `tkParticleColor` and `tkParticleFrame`, zero-GC back-to-front sorting (skipped under WBOIT/Additive), and vertex-shader camera/velocity-stretched billboard expansion.
  - Both backends use pooled instances, reusable row records and `DrawOrder` indices. Compatible rows from multiple bindings share a run, with submission tracking for every contributing source. Pure additive lists bypass sorting. Mixed lists respect transparent barriers and winding. WBOIT integration and verification of zero steady-state heap allocations remain open.
- [x] 1.3 Implement camera-facing centerline ribbon expansion in `particleOutputs.ts` and particle vertex shaders so ribbons without explicit `edge` vectors face each camera cleanly.

## 2. Soft Depth Fade, Flipbook/Flow-Map Blending & Lit Smoke Shaders

- [ ] 2.1 Implement soft-particle depth fade (`precision highp float;`, standard-Z and reversed-Z linear depth parity, premultiplied + additive RGB attenuation, budget-skip sentinel) across WebGL2 and WebGPU particle materials, wiring `softDepthRange > 0` into `device.ts` single-pass opaque depth demand.
  - Standard-Z fade, budget fallback and per-view capture lifetime pass on both backends. The same pixel checks pass with reversed depth forced in an isolated renderer. The production single-pass opaque and reversed-Z pipeline change is pending.
- [ ] 2.2 Implement dual-frame sub-UV flipbook cross-fading (with half-texel tile insets and optional flow-map warping) and translucent wrap + Henyey-Greenstein forward-scattering shading for `lit` particles across WebGL2 and WebGPU.
  - Fractional and discrete sampling pass on both backends, including lit materials. Flow and wrap lighting remain open.
- [ ] 2.3 Add unit and pixel regression tests verifying single-draw instancing for 200 blended billboards, smooth soft-particle floor intersection fade, head-on velocity-stretch stability, flipbook frame interpolation without tile bleed, and `bun run check` + `bun run test` passing.
  - The particle regression group passes on WebKit WebGL2, WebKit WebGPU and Chrome WebGL2, including camera changes, shader preparation, helper-free screenshots, multi-emitter uploads, shared geometry and device replacement. Repository-wide checks remain open.
