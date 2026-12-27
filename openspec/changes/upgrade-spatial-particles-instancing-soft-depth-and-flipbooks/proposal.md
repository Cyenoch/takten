# Why

The original `ParticleDraws.blended` path creates a Three.js mesh for every admitted row and looks up a material sample for every tint and opacity pair. `Instances.transparent` already merges adjacent compatible meshes after sorting. An isolated smoke emitter can therefore cost one GPU draw even while consuming hundreds of scene objects and drawable slots. The early drawable limit can discard most of a burst before that merge happens.

The standard materials also clip sharply at solid surfaces. Sparks require manual orientation, trails require two authored edges, and animated sprite sheets require a custom program. These limitations affect the appearance and cost of layered combat effects.

# What Changes

- Admit a standard blended billboard, quad or mesh binding as one drawable, charge triangles per admitted row, and reuse dynamic instance buffers. Sort against the full transparent scene for each camera and submit adjacent compatible rows together across emitters. Glass and winding changes can split runs.
- Carry linear tint, opacity, optional velocity and optional sheet frames with each instance. Expand camera-facing and velocity-stretched billboards in the vertex shader. Let trails use a centerline and width, preserving explicit edge pairs.
- Add optional `softDepthRange` in world units to standard particle materials. Share the view's opaque depth capture with existing consumers. Fall back to ordinary depth testing and report skipped input when the view exhausts its capture budget. Screenshots refresh any admitted input drawn with editor helpers.
- Add fractional flipbook animation with tile-safe filtering. The proposed follow-on shading work adds a motion-vector flow map, diffuse wrap and directional forward scattering for lit smoke.

# Capabilities

### Modified Capabilities

- `system-particle-programs` covers validated output bindings and access to world velocity.
- `system-3d-rendering` covers camera ordering, pooled instances, budgets and ribbon expansion.
- `system-rendering-shaders` covers depth fade, flipbook sampling and the proposed flow and smoke lighting options.

# Impact

- The affected runtime packages are `@takten/graphics3d`, `@takten/particles` and `@takten/render-pixi`. They reuse Three.js and `@takten/render`'s draw ordering and resource ledger.
- Quality-tier output admission counts standard instances as a binding. The particle simulation retains its existing limits, fixed-step state and seeds.
- The current renderer draws a separate single-sample opaque pass for inputs. Single-pass depth sharing and enabling reversed-Z depend on `unify-spatial-pipeline-parity-and-single-pass-opaque`. Weighted blended order-independent transparency (WBOIT) depends on `add-transmission-pyramid-wboit-and-msaa-blend-preservation`.

# Non-Goals

- Reworking the WebGPU compute particle simulator or adding a WebGL2 compute simulator.
- Volumetric ray marching.
