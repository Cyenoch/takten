# Why

Takten currently provides no dedicated planar reflection camera or physical water rendering pipeline. Games needing mirrors, reflective polished floors, lakes, rivers, or oceans face four major blockers:

1. **No oblique-clipped planar reflections**: Screen-Space Reflections (`add-spatial-contact-shadows-hiz-ssr-smaa-and-camera-optics`) cannot reflect geometry off-screen, overhead ceilings, or surfaces seen from steep top-down angles, and naive mirrored cameras render unwanted underwater/behind-mirror geometry into the reflection.
2. **No deterministic wave displacement & physical underwater optics**: Water surfaces require smooth multi-octave wave geometry with exact analytical normals, depth-dependent Beer-Lambert light absorption, and refractive distortion that rejects above-water foreground silhouettes (preventing foreground characters standing in front of water from smearing into refracted pixels).
3. **No underwater caustics or depth-gap shoreline foam**: Calm pools and shallow shorelines look flat and disconnected from the seabed without depth-reconstructed animated caustics and soft contact foam where water meets terrain or piers.
4. **No interactive surface wakes or ripples**: Boats, swimming characters, and projectiles entering water produce no expanding wave-equation ripples on the water normal field.

# What Changes

- **First-class `PlanarReflection3D` with Lengyel Oblique Near-Plane Clipping**: Add an ECS `PlanarReflection3D` component usable by mirrors, flat floors, and calm water bodies that renders a mirrored virtual camera with an exact oblique near-plane clipping projection matrix (supporting both standard-Z and reversed-Z projections) into a pooled half/quarter-res HDR target with optional roughness blur.
- **First-class `Water3D` surface pipeline**: Add an ECS `Water3D` component combining:
  - Deterministic multi-octave **Gerstner waves** (vertex displacement + exact analytical tangent/binormal/normal, queryable on CPU for buoyancy alignment if desired);
  - Depth-based **Beer-Lambert color absorption** + single-pass opaque refraction sampling the roughness mip pyramid with **above-water foreground depth rejection**;
  - Depth-reconstructed animated **underwater caustics** projected onto submerged opaque geometry;
  - Animated depth-difference **shoreline foam** + Schlick Fresnel blending between underwater refraction and planar reflection / SSR / IBL.
- **Interactive 2D wave-equation ripple map**: Add an optional camera-centered ping-pong heightfield target (`256^2` `RG16F`) driven by moving `WaterDisturber3D` entities (footsteps, wakes, impacts) that perturbs water surface normals and foam crests in real time.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Support `PlanarReflection3D` with oblique near-plane clipping and `Water3D` with deterministic Gerstner waves, Beer-Lambert refraction, caustics, shoreline foam, and interactive ripples across quality tiers.
- `system-rendering-shaders` — Specify standard-Z and reversed-Z oblique projection math, foreground-rejected water refraction, depth-reconstructed caustics, Gerstner wave vertex normals, and 2D wave-equation ripple propagation in `highp` across WebGL2 and WebGPU.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/math` (shared deterministic Gerstner wave evaluator), `packages/core/render`, `packages/backends/render-pixi`.
- **Dependencies**: Zero new dependencies. Reuses the single-pass opaque depth buffer (`unify-spatial-pipeline-parity-and-single-pass-opaque`) and opaque mip pyramid (`add-transmission-pyramid-wboit-and-msaa-blend-preservation`).
- **Determinism**: Gerstner wave height/normal evaluation uses `@takten/math` deterministic trig helpers so CPU gameplay buoyancy queries and GPU vertex displacement agree; ripple ping-pong and reflections remain strictly presentation-only.

# Non-Goals

- Full 3D Eulerian/SPH Navier-Stokes liquid fluid simulation or breaking wave spray meshes.
- Infinite nested recursive mirrors (planar reflection cameras skip rendering other `PlanarReflection3D` surfaces to prevent recursion loops).
