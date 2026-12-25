# Proposal

## Why

Takten's 3D lighting and shadow path currently restricts shadows to a single orthographic frustum on directional lights (`setShadow` ignores `SpotLight` and `PointLight` even though `Light3D.castShadow` exists on all light kinds). Across wide 3D environments, a single orthographic box forces a harsh trade-off between blocky close-up shadows and short shadow reach, lacks near-plane caster extrusion for tall occluders behind the camera slice, and applies a constant bias across distances. In addition, local point and spot light admission in `SpatialScene.prepareView` ranks lights purely by `intensity / distanceSquared(camera)` without testing bounded light volumes against the camera frustum, letting off-screen lights behind the camera evict visible lights in front.

## What Changes

- Add Practical Split Scheme Cascaded Shadow Maps (CSM) for directional lights with quality-tiered cascade counts (1–4), per-cascade world-texel snapping, near-plane caster pancake margin, texel-scaled normal-offset bias, smooth cascade-border transition blending and distance shadow fade across WebGL2 and WebGPU without mutating global shader chunks.
- Enable bounded shadow casting for `SpotLight` (and opt-in bounded `PointLight` shadows on high quality) under explicit per-tier caster budgets prioritized by `Light3D.priority`, frustum visibility and projected screen importance.
- Add camera-frustum culling for bounded `PointLight` spheres and `SpotLight` cones before applying the active quality tier's local light cap so off-screen lights behind the camera never displace visible lights.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Specify cascaded directional shadows with stabilization, caster margin and transition blending, bounded local spot/point shadow budgets, and frustum-culled local light admission.
- `system-rendering-shaders` — Specify per-material isolated cascade selection, texel-scaled normal bias and cascade-border blending across WebGL2 and WebGPU without mutating shared global shader chunks.

## Impact

Extends `@takten/graphics3d` (`Light3D` cascade split, lambda, blend and caster margin fields with schema migration and authoring hints), `@takten/render` (`QualityTier` cascade and local-shadow budgets), and `@takten/render-pixi` (`three/lights.ts`, `three/scene.ts`, `three/atmosphere.ts`, `three/measure.ts` and `pixels/` shadow checks). Presentation-only; zero impact on ECS simulation hashes or 2D-only builds.

## Non-Goals

Baked lightmaps, ray-traced shadows, clustered compute light culling grids or virtual shadow maps.
