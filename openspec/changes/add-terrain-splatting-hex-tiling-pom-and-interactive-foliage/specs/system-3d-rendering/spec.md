## ADDED Requirements

### Requirement: Multi-Layer Height-Blended Terrain Splatting and Triplanar Cliffs

`@takten/graphics3d` MUST provide `TerrainSurface3D` supporting 4 to 8 PBR terrain layers driven by splat weight maps, height-map-modulated sharp crevice transitions, and automatic slope-triggered triplanar projection so steep cliffs never stretch UVs.

#### Scenario: Grass and cobblestone layers blend crisply along height crevices

- **WHEN** a `Terrain3D` entity binds `TerrainSurface3D` with grass and cobblestone layers using height-weighted blending
- **THEN** grass fills recessed mortar gaps while raised stone faces remain sharp rather than washing into a soft alpha gradient

#### Scenario: Steep terrain cliff switches smoothly to triplanar projection

- **WHEN** terrain surface normal slope exceeds the configured `triplanarSlopeThreshold`
- **THEN** world-space triplanar blending replaces planar XZ UVs smoothly without visible horizontal stretching or world-normal inversion

### Requirement: Stochastic Hex-Tiling Anti-Repetition and Micro-Detail Maps

`Surface3D` and `TerrainSurface3D` MUST support opt-in 3-tap hexagonal stochastic tiling (`hexTiling: bool`, `hexScale`, `hexContrast`) and distance-faded micro-detail albedo/normal maps to eliminate visible texture grid repetition across large surfaces.

#### Scenario: Expansive ground plane removes macro tiling artifacts with continuous mipmaps

- **WHEN** a repeating ground texture enables `hexTiling` on a large plane viewed at a grazing angle
- **THEN** hexagonal cell randomization breaks grid periodicity while preserving crisp mipmap selection via explicit UV gradients and rotated normal-map shading

### Requirement: Parallax Occlusion Mapping with Optional Self-Shadowing

`Surface3D` MUST support opt-in Parallax Occlusion Mapping (`heightMap`, `parallaxScale`, `parallaxSteps`, `parallaxSelfShadow`) on `medium` and `high` quality tiers, degrading cleanly to normal mapping on `low` tier.

#### Scenario: Cobblestone wall exhibits view-dependent depth parallax and self-shadowing

- **WHEN** a surface binds a linear height map with `parallaxScale > 0` on `high` tier
- **THEN** the fragment shader displaces albedo, normal, roughness, and AO UVs along the tangent view ray with binary hit refinement and optional directional self-shadowing

### Requirement: Deterministic Instanced Foliage with GPU Wind and Actor Bending

`@takten/graphics3d` MUST provide `Foliage3D` and `WindField3D` components that scatter instanced vegetation deterministically from explicit seeds over terrain/surfaces, animate canopies and grass in a coherent GPU wind field, and bend foliage away from registered moving actors.

#### Scenario: Identical seed and heightfield yield bit-identical foliage placements

- **WHEN** two runs build a `Foliage3D` scatter patch from the same seed, density, slope/altitude mask, and `Terrain3D` heightfield
- **THEN** every instance transform and scale is bit-identical across runs and renders in a single instanced draw call per mesh species

#### Scenario: Moving character bends nearby grass cleanly and recovers after passing

- **WHEN** an entity tagged as a foliage bender walks through a `Foliage3D` grass field
- **THEN** blades within the actor's radius tilt radially outward via the rolling world-space bend map and relax smoothly back upright after the actor moves on
