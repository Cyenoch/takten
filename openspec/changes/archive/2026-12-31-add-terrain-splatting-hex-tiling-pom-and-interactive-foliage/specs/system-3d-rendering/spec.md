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

`@takten/procgen` SHALL provide seeded `scatterSurface` placements. `@takten/graphics3d` SHALL animate `Foliage3D` model slots using the shared weather `WindField3D` and bend them away from displayed `FoliageBender3D` actors. The same presentation sample SHALL drive every occurrence of a species without advancing simulation state.

#### Scenario: Identical seed and heightfield yield bit-identical foliage placements

- **WHEN** two runs build an instanced vegetation patch from the same seed, density, slope/altitude mask, and `Terrain3D` heightfield
- **THEN** every instance transform and scale is bit-identical across runs and each compatible mesh and material batch uses one instanced draw per pass

#### Scenario: A distant grass patch recedes

- **WHEN** a short grass batch has an authored fade interval and the active camera moves from its start to its end
- **THEN** the grass tips recede continuously toward the ground, including in still air, while their roots stay in place

#### Scenario: Moving character bends nearby grass cleanly and recovers after passing

- **WHEN** an entity tagged as a foliage bender walks through a `Foliage3D` grass field
- **THEN** blades within the actor's radius tilt radially outward via the rolling world-space bend map and relax smoothly back upright after the actor moves on

### Requirement: Continuous terrain paint and landscape detail

A terrain material SHALL preserve authored paint and blend soil, stone and vegetation by altitude, inclination and local relief. Scattering SHALL use an explicit seed, a density mask and the exact support surface. Both authored and scattered plants SHALL participate in instance rendering and distance-based detail selection.

#### Scenario: Split a hillside into chunks

- **WHEN** the same hillside is populated as a single rectangle and as adjoining rectangles in reverse order
- **THEN** each accepted point has the same transform, elevation and species in both results, with no duplicates at shared edges
- **AND** removing density in one patch leaves surviving plants in place

#### Scenario: Paint and change detail

- **WHEN** a brush modifies the ground and the view switches between geometric levels
- **THEN** the painted tint remains visible and surface features stay anchored in local metres
- **AND** a zero weight mask has a defined base material and finite lighting

### Requirement: View-specific continuous rigid model levels

A positive `VisibilityRange3D.transition` SHALL request exact detail before the hard error or distance boundary. The renderer SHALL render a full base during loading and complementary coverage while both levels are active. A zero band SHALL retain discrete selection and its hysteresis.

#### Scenario: Zoom and return

- **WHEN** an orthographic view crosses the transition twice and another view continues to show the same model close up
- **THEN** the first view shows the same coverage for the same projected error in either direction, and the second retains its own level
- **AND** transparent parts draw once, displayed picks identify the original entity and a missing fine asset never leaves holes

### Requirement: Authored roots in merged vegetation

A primitive MAY carry `_TAKTEN_FOLIAGE`, one non-normalized FLOAT SCALAR per vertex. Each value SHALL be a finite, nonnegative height above that plant's root in local metres. Zero SHALL pin the vertex. Without the attribute, use local Y relative to `Foliage3D.rootY`. Import, generated levels and native packing SHALL preserve the heights independently of UV and color.

#### Scenario: Two plants share a draw on a hillside

- **WHEN** a merged mesh contains plants with distinct ground heights, a rigid prop and a painted cutout
- **THEN** both feet and the prop stay fixed while the two tips move according to their own authored heights and the cutout retains its original shape
- **AND** geometry without this attribute pays no extra vertex storage

#### Scenario: Invalid root stream

- **WHEN** a height stream contains a negative or non-finite value, a different count or an invalid type
- **THEN** import rejects the candidate with its primitive and attribute location before publication
