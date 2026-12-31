## ADDED Requirements

### Requirement: Real-Time 3D Render Debug Visualization Modes

The 3D renderer MUST support opt-in per-view diagnostic visualization modes (`"none"`, `"albedo"`, `"normal"`, `"roughness"`, `"metalness"`, `"linearDepth"`, `"shadowCascades"`, `"lightClusters"`, `"overdraw"`, `"mipDensity"`, `"aoBentNormal"`, `"ssil"`, `"ssr"`, `"wireframe"`) across WebGL2 and WebGPU, stripping unused debug shaders from production builds when disabled.

#### Scenario: Shadow cascade and light-cluster heatmaps visualize live spatial partitioning

- **WHEN** a developer switches a camera view to `"shadowCascades"` or `"lightClusters"` debug mode
- **THEN** the viewport overlays false-color cascade split bands or per-cluster active local light density heatmaps matching the live shadow and cluster assignments

#### Scenario: Overdraw and mip-texel density overlays reveal fill-rate and texture-resolution waste

- **WHEN** a view selects `"overdraw"` or `"mipDensity"` debug mode
- **THEN** `"overdraw"` accumulates additive per-pixel shaded-fragment counts into a readable heatmap and `"mipDensity"` colors surfaces by computed hardware mip level relative to texel density

#### Scenario: Debug mode `"none"` incurs zero runtime shader or target overhead

- **WHEN** debug visualization mode is `"none"`
- **THEN** the renderer executes the unmodified production render graph with zero extra debug passes or render-target allocations

### Requirement: Complete 3D Memory and Sampler Telemetry in measureScene

`measureScene` (`packages/backends/render-pixi/src/three/measure.ts`) MUST account for all active 3D GPU allocations — including single 2D shadow atlases, local spot/point shadow maps, `BatchedMesh` pools, Hi-Z/SSR/SSIL/WBOIT targets, reflection probes, and peak fragment texture-unit bindings per view.

#### Scenario: Scene measurement reports complete shadow atlas and BatchedMesh bytes

- **WHEN** diagnostics run on a view containing a 2D shadow atlas, `BatchedMesh` groups, and local reflection probes
- **THEN** `measureScene` includes all atlas, batch, and probe GPU byte sizes plus peak sampler count against `gpuCaps.maxTextureImageUnits`
