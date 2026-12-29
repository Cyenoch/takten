# Why

> `deliver-spatial-lighting` owns cluster selection and irradiance probes on all three renderers. The rectangular area light remains a separate proposal.

Takten's 3D direct and indirect lighting pipeline hits three practical limits in rich scenes with many local fixtures, architectural lighting, and multi-room indirect illumination:

1. **Tight global local-light cap and O(N) per-fragment light loops (`packages/backends/render-pixi/src/three/scene.ts:1635`)**: The renderer caps all active `PointLight` and `SpotLight` entities per view to `4 / 8 / 16` (`low / medium / high`) and shades every fragment against every active light in the view regardless of distance. Scenes with streetlamps, interior sconces, torches, or combat muzzle flashes silently drop lights (`omittedLights`) while paying full fragment cost even where only 1–2 lights intersect a surface.
2. **No physically based area lights (`packages/features/graphics3d/src/components.ts:147-169`)**: `Light3D.kind` supports only `ambient`, `directional`, `point`, `spot`, and `hemisphere`. Windows, architectural ceiling panels, display screens, and studio softboxes cannot emit physically based rectangular specular/diffuse illumination even though Three.js `0.188.0` natively ships `RectAreaLight` with Linearly Transformed Cosine (LTC) GGX tables for both WebGL2 and WebGPU.
3. **No localized baked indirect GI for dynamic entities**: Static levels can use a global hemisphere light and environment map, but characters and dynamic props moving between sunlit courtyards, shadowed corridors, and warmly lit rooms receive uniform ambient lighting with no localized bounce irradiance.

# What Changes

- **Clustered Forward+ local light culling**: Partition the camera frustum into a logarithmic-depth 3D cluster (froxel) grid on `medium` and `high` quality tiers — using GPU compute cluster assignment (`storage` buffers + atomic light index list) on WebGPU and compact frustum-cluster texture packing on WebGL2 — raising active per-view local light budgets up to 64 (`medium`) / 256 (`high`) while shading each fragment only against lights intersecting its cluster, and degrading cleanly to the prioritized top-N cap on `low`.
- **Physically based rectangular area lights (`RectAreaLight` via LTC)**: Extend `Light3D.kind` with `"rectArea"` (`width`, `height`), wired to Three.js `0.188.0` `RectAreaLight` + `RectAreaLightUniformsLib` (WebGL2) / `RectAreaLightTexturesLib` (WebGPU) with deterministic view priority budgeting and `highp` GGX LTC evaluation.
- **3D Light Probe Irradiance Volumes (`LightProbeVolume3D`)**: Add an ECS `LightProbeVolume3D` component storing a compact 3D grid of L2 Spherical Harmonics (9 RGB coefficients per probe) baked offline or loaded as a lightweight binary asset, with trilinear + normal-bias anti-leakage lookup for dynamic entities traversing multi-room spaces alongside static UV1 `lightMap` / `aoMap` surfaces.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Support Clustered Forward+ local light culling, `Light3D.kind: "rectArea"` area lights, and `LightProbeVolume3D` L2 spherical-harmonics irradiance grids across quality tiers.
- `system-rendering-shaders` — Define `highp` logarithmic cluster slice indexing, cluster light-index table lookups, LTC area-light GGX evaluation, and normal-biased trilinear SH L2 irradiance sampling across WebGL2 and WebGPU.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/core/assets`, `packages/core/render`, `packages/backends/render-pixi`, `packages/tools/media`.
- **Dependencies**: Reuses Three.js `0.188.0` `RectAreaLight`, `RectAreaLightUniformsLib`, `RectAreaLightTexturesLib`, and `SphericalHarmonics3` / `LightProbe`. Zero new runtime dependencies.
- **Determinism**: Presentation lighting only; zero simulation state mutation.

# Non-Goals

- Real-time dynamic multi-bounce global illumination or hardware ray-traced diffuse GI.
- Shadow maps cast by `RectAreaLight` (LTC area lights remain non-shadow-casting; combine with `SpotLight` shadows or screen-space contact shadows when occlusion is needed).
- Deferred G-buffer rendering (Takten stays Forward / Clustered Forward+ to preserve MSAA, custom `@spatial` materials, and transparent parity).
