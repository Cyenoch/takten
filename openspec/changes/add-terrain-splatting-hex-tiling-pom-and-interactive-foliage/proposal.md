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
- **Deterministic instanced foliage, GPU wind field & interactive actor bend map**: Add `Foliage3D` (deterministic seeded scatter over `Terrain3D` or surface bounds with slope/height/density masks, distance fade/LOD, and `alphaHash`/cutout support) and `WindField3D` (global gust direction/turbulence + rolling camera-centered world-space actor bend render target for footprints, legs, and wheels).

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Support `TerrainSurface3D` multi-layer height-blended splatting and triplanar cliffs, stochastic hex-tiling, micro-detail maps, POM, and deterministic instanced `Foliage3D` with `WindField3D` and actor bend maps.
- `system-rendering-shaders` — Specify `highp`-safe hex-tiling with `textureGrad` and rotated tangent normals, slope-weighted triplanar blending, binary-refined POM with self-shadowing, and GPU wind/bend vertex deformation across WebGL2 and WebGPU.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/core/render`, `packages/backends/render-pixi`, `packages/math` (deterministic seeded scatter helpers).
- **Dependencies**: Zero new dependencies. Composes directly with CDLOD terrain (`optimize-spatial-picking-culling-and-terrain-lod`), thin-surface translucency (`add-visibility-bitmask-ssil-bent-normals-and-sss`), and `alphaHash` (`improve-spatial-shading-antialiasing-and-fidelity`).
- **Determinism**: Foliage placement derives deterministically from explicit seeds and heightfield data; wind/bend deformation is strictly presentation-only with zero simulation state mutation.

# Non-Goals

- Runtime voxel terrain carving or destructible mesh boolean CSG.
- Physical cloth/hair rigid-body simulation for individual grass blades.
