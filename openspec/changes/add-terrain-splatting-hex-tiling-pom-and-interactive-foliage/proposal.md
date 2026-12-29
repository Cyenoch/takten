# Why

Outdoor worlds built on `Terrain3D` and large modular surfaces currently hit four visual limitations that immediately betray low-fidelity tiling and rigid intersections:

1. **Single-texture terrain without height blending or cliff projection**: `Terrain3D` binds a single `Surface3D` material, causing steep cliffs to stretch UVs horizontally and preventing crisp biome transitions (grass, dirt, mud, rock, snow) or smooth prop-to-terrain contact blending.
2. **Visible texture repetition on large floors and landscapes**: Standard UV tiling repeats macro features in an obvious grid across expansive ground planes, roofs, and walls.
3. **Flat architectural and ground relief**: Brick walls, cobblestones, and carved stone rely purely on tangent-space normal maps with zero parallax depth or micro-detail layering.
4. **No GPU wind-animated or actor-interactive foliage scattering**: Dense grass blades, ferns, and ground cover cannot scatter deterministically over terrain or bend coherently under wind gusts and moving characters/vehicles without hand-rolling custom shaders and entity pools.

# What Changes

- Let managed spatial shaders sample repeating material layers with explicit gradients. Store linear material channels together so one binding can supply the normals, surface variation and height of several ground materials.
- Preserve an independent linear alpha channel alongside sRGB colour in spatial weight maps, including at zero alpha and across mip levels.

- **Multi-layer height-blended terrain splatting, triplanar cliffs & terrain-prop contact blending**: Add `TerrainSurface3D` supporting 4–8 PBR material layers packed into texture arrays (`sampler2DArray` / atlas), splat-weight maps, height-map-modulated crevice blending (sharp grass-over-stone seams), automatic triplanar projection above configurable slope angles, and opt-in depth-based terrain-to-prop contact blending.
- **Stochastic Hex-Tiling anti-repetition & micro-detail maps**: Add opt-in 3-tap hexagonal stochastic texture sampling (with rotated normal-map tangent recovery and `textureGrad` derivative preservation to avoid mip seams) plus distance-faded micro-detail albedo/normal overlays on `Surface3D` and `TerrainSurface3D`.
- **Parallax Occlusion Mapping (POM) with self-shadowing**: Add opt-in height-map POM on `Surface3D` (`heightMap`, `parallaxScale`, `parallaxSteps`, `parallaxSelfShadow`) with grazing-angle step scaling, binary refinement, and `highp` tangent-space raymarching across WebGL2 and WebGPU.
- **Scattered and authored vegetation**. Use the same material selection and deformation for rigid model instances, authored groves and generated detail. Read the weather system's `WindField3D`, pin roots and rigid atlas samples, and let `FoliageBender3D` actors leave a recovering wake in a rolling world-space field. Seed, slope, height and local density govern distribution. Rendering controls distance fade.
- **Landscape materials and geometric detail**. Preserve brush color and authored ground cover while adding slope, altitude and height-weighted material detail. Let adjacent regions share a continuous sampling lattice. Cross-fade rigid model levels in a view-specific error band, including their depth, shadows, ID masks and picks.

# Capabilities

### Modified Capabilities

- `module-content-assets` — Derive and validate a bounded-error rigid base from the exact source while preserving material and instance selectors.
- `system-3d-rendering` — Support `TerrainSurface3D` multi-layer height-blended splatting and triplanar cliffs, stochastic hex-tiling, micro-detail maps, POM, and deterministic instanced `Foliage3D` with `WindField3D` and actor bend maps.
- `system-rendering-shaders` — Specify `highp`-safe hex-tiling with `textureGrad` and rotated tangent normals, slope-weighted triplanar blending, binary-refined POM with self-shadowing, and GPU wind/bend vertex deformation across WebGL2 and WebGPU.

# Impact

- **Affected packages** include graphics3d, procgen, render, render-pixi, render-native, build and media.
- **Dependencies**. No new runtime dependencies. The media compiler uses meshoptimizer 1.1.1 and @gltf-transform/functions 4.5.1. Terrain levels retain the morph and seam rules in `optimize-spatial-picking-culling-and-terrain-lod`. Model selection reuses the exact and resident handles from `stream-spatial-environments-and-lods`.
- **Determinism**: Foliage placement derives deterministically from explicit seeds and heightfield data; wind/bend deformation is strictly presentation-only with zero simulation state mutation.

# Non-Goals

- Runtime voxel terrain carving or destructible mesh boolean CSG.
- Physical cloth/hair rigid-body simulation for individual grass blades.

## Generated rigid model levels

Artists can request a cheaper base from a rigid GLB in the model importer. Scene placements use the same base, deviation and screen tolerance as supplied model levels. Keep the exact source for close views, authoring, collision and navigation. Preserve alpha coverage, semantic parts and instance ordering, and measure the cost of the base alongside the exact asset.
