## ADDED Requirements

### Requirement: Planar Reflection Cameras with Oblique Near-Plane Clipping

`@takten/graphics3d` MUST provide a `PlanarReflection3D` component that renders a mirrored virtual view using an oblique near-plane projection aligned to the reflector plane (eliminating behind-plane geometry in hardware) into a pooled target tracked by `PhysicalResourceLedger`, preventing recursive self-reflection.

#### Scenario: Mirror or calm water reflects overhead scene without behind-plane artifacts

- **WHEN** an entity with `PlanarReflection3D` lies between a ceiling light above and submerged geometry below
- **THEN** the planar reflection target captures the mirrored ceiling light cleanly while hardware oblique near-plane clipping discards all geometry below the reflector plane under both standard-Z and reversed-Z

#### Scenario: Two facing mirrors never trigger infinite reflection recursion

- **WHEN** two `PlanarReflection3D` mirrors face each other in the same view
- **THEN** each planar reflection pass masks out planar reflector receivers (falling back cleanly to IBL inside secondary reflections) and respects the per-view planar reflection budget

### Requirement: Physical Water3D Pipeline with Gerstner Waves, Refraction, Caustics, and Foam

`@takten/graphics3d` MUST provide a `Water3D` component delivering deterministic Gerstner wave displacement, depth-based Beer-Lambert absorption, foreground-rejected screen-space refraction, depth-reconstructed underwater caustics, Fresnel reflections, and depth-gap shoreline foam across WebGL2 and WebGPU.

#### Scenario: Foreground character standing in front of water does not smear into refraction

- **WHEN** an opaque character stands between the camera and a refracting `Water3D` surface
- **THEN** refracted UV offsets whose sampled opaque depth is closer to the camera than the water fragment fall back to the unperturbed water pixel depth so the character never bleeds into the water interior

#### Scenario: Shallow water shows clear seabed caustics and shoreline foam while deep water absorbs light

- **WHEN** a sloped seabed descends beneath a `Water3D` plane
- **THEN** shallow depths reveal Beer-Lambert-tinted seabed pixels with animated caustics and shoreline contact foam while deeper water transitions smoothly to deep absorption color and Fresnel sky/planar reflections

#### Scenario: Deterministic Gerstner evaluation aligns GPU waves with CPU queries

- **WHEN** gameplay queries water surface height at `(x, z, t)` via the shared `@takten/math` Gerstner evaluator
- **THEN** the returned elevation matches the rendered `Water3D` vertex displacement within float32 tolerance across runs

### Requirement: Interactive World-Space Water Ripples

`Water3D` MUST support an optional camera-centered 2D wave-equation ripple heightfield driven by moving `WaterDisturber3D` entities that perturbs water normals and crest foam around wakes and splashes.

#### Scenario: Moving boat or actor leaves expanding wake ripples on water

- **WHEN** a `WaterDisturber3D` entity moves across a `Water3D` surface on `medium` or `high` tier
- **THEN** concentric wake ripples propagate across the ripple target, perturb specular reflection normals smoothly, and damp back to calm water after the disturber exits
