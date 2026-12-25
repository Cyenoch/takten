# Why

Takten's 3D particle presentation renderer (`packages/backends/render-pixi/src/three/particleOutputs.ts`) currently treats blended 3D particles as individual scene meshes and omits foundational VFX shading features needed for production 3D effects:

1. **Zero instancing for blended billboards, quads, and beams (`particleOutputs.ts:318-322`, `436-517`)**: Only opaque unblended `mesh` bindings without opacity or custom materials enter `this.instances()`. Every single translucent billboard, quad, or beam particle allocates its own Three.js `Mesh`, per-particle material lookup, and scene node — turning a 150-particle smoke or spark burst into 150 separate scene meshes and draw-call overhead.
2. **Hard geometry intersections (no soft particles)**: Translucent billboards, quads, beams, and ribbons/strips clip abruptly against floors, walls, and characters with harsh razor-sharp intersection lines because they do not fade smoothly against the single-pass opaque depth buffer.
3. **No built-in sub-UV flipbook or flow-map animation**: Fire, smoke, explosion, and hit-flash sprite sheets cannot advance frames or smoothly cross-fade between adjacent flipbook tiles on standard 3D particle outputs without authoring custom `@spatial` shaders.
4. **No velocity-stretched billboards, camera-facing centerline ribbons, or translucent lit smoke**: Sparks and rain cannot stretch automatically along particle velocity; ribbons require authoring manual left/right edge vectors instead of expanding a centerline toward the camera; and `lit` smoke particles lack wrap/back-scatter translucency.

# What Changes

- **Instanced blended billboards, quads, and velocity-stretched particles**: Replace per-particle `Mesh` allocation in `particleOutputs.ts#blended` with pooled per-emitter `InstancedMesh` buffers carrying per-instance transform/velocity-stretch, RGBA tint+opacity, and flipbook frame attributes, with deterministic back-to-front index sorting (or WBOIT compatibility when enabled on the view).
- **Soft particles (opaque depth-buffer fade)**: Add opt-in `softDepthRange` (world meters) on 3D billboards, quads, beams, and ribbons/strips sampling the single-pass opaque depth buffer with unified standard-Z / reversed-Z linear depth reconstruction to softly attenuate alpha near solid geometry intersections.
- **Sub-UV flipbook sheet animation & optional flow-map blending**: Add optional flipbook parameters (`flipbookCols`, `flipbookRows`, `flipbookFrame` scalar/channel, `flipbookBlend` cross-fade, optional flow-map texture and distortion strength) natively inside standard 3D particle materials on WebGL2 and WebGPU.
- **Velocity-stretched sparks, camera-facing centerline ribbons & wrap-lit smoke**: Add `billboardMode: "camera" | "velocityStretched"` (`stretchScale`, `minLength`), automatic camera-facing centerline ribbon expansion (when `edge` is omitted, expanding by `width` perpendicular to camera view and ribbon tangent), and optional translucent wrap / forward-scattering shading for `lit` particles.

# Capabilities

### Modified Capabilities

- `system-particle-programs` — Extend 3D particle output bindings with velocity-stretched billboards, soft-particle depth range, sub-UV flipbook parameters, camera-facing centerline ribbons, and translucent lit smoke options.
- `system-3d-rendering` — Render blended billboards, quads, and stretched particles through pooled instanced buffers with back-to-front sorting or WBOIT compatibility, eliminating per-particle `Mesh` churn.
- `system-rendering-shaders` — Implement `highp`-safe soft-particle depth fade (standard-Z and reversed-Z parity), sub-UV dual-tile flipbook / flow-map blending, and wrap-lit particle shading across WebGL2 and WebGPU.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/features/particles`, `packages/core/render`, `packages/backends/render-pixi`.
- **Dependencies**: Zero new dependencies. Integrates directly with single-pass opaque depth capture (`unify-spatial-pipeline-parity-and-single-pass-opaque`) and opt-in WBOIT (`add-transmission-pyramid-wboit-and-msaa-blend-preservation`).
- **Determinism**: Strictly presentation-side particle output rendering; particle simulation rows, seeds, and admission budgets remain unchanged.

# Non-Goals

- GPU compute particle simulation rewrite on WebGL2 (WebGPU compute particles already exist in `packages/backends/render-pixi/src/compute/`).
- Volumetric raymarched smoke (handled in `upgrade-spatial-lighting-ao-tonemapping-and-volumetrics`).
