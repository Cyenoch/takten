## ADDED Requirements

### Requirement: Per-Submesh Rigid Instancing for Multipart Models

The 3D instancing pipeline MUST decompose rigid (unposed or rest-posed) multipart `Model3D` instances into per-primitive world-baked submissions grouped by compatible geometry, material, layer, shadow, and cutaway state instead of falling back to individual draws.

#### Scenario: Identical multi-material models collapse into one instanced draw per submesh

- **WHEN** a scene places 100 unposed copies of a 3-part rigid GLB model with distinct transforms
- **THEN** the renderer emits 3 `InstancedMesh` draws (one per unique submesh) instead of 300 separate draws, preserving exact child transforms, `SurfaceOverride3D`, shadows, and GPU pick identity

#### Scenario: Animated or sheared multipart hierarchies fall back cleanly per affected part

- **WHEN** one instance of a multipart model has active node animation or shear transform
- **THEN** only incompatible parts fall back to individual submission while unaffected rigid instances remain batched

#### Scenario: A cutaway group applies only to its own view

- **WHEN** otherwise compatible non-casting ranged placements in different cutaway groups appear in a clear view and a focused view on a layer outside all visible decal receiver masks
- **THEN** the clear view shall batch those placements together and the focused view shall preserve the marked opening, independent of view order
- **AND** held picks shall retain the displayed opening and owner, while shadow coverage and interior visibility continue to respect their authored groups

#### Scenario: Decal receivers retain independent projection bounds

- **WHEN** a visible projector targets a layer containing ranged placements in different inactive cutaway groups
- **THEN** each group shall retain its own receiver bounds, normal-map requirements and sampler budget even when the placements otherwise qualify for the same batch

### Requirement: Heterogeneous Multi-Geometry Batching via BatchedMesh

The 3D renderer MUST support grouping static opaque drawables that share a compatible material and vertex attribute layout across distinct geometries into Three.js `BatchedMesh` containers with per-object frustum culling, physical ledger accounting, and `BatchStats` diagnostics.

#### Scenario: Distinct static props sharing one material draw in a single BatchedMesh

- **WHEN** a view renders multiple distinct static geometries (such as modular tiles or `.voxel` parts sharing an atlas material) eligible for `BatchedMesh` batching
- **THEN** the renderer packs their vertex/index buffers into a shared `BatchedMesh`, submits them in one multi-draw call, and culls off-screen instances individually

#### Scenario: Exceeding geometry or vertex pool capacity splits deterministically without losing draws

- **WHEN** the total vertex, index, or instance count exceeds a single `BatchedMesh` pool limit
- **THEN** the batcher opens an overflow `BatchedMesh` deterministically and reports accurate instance, draw, reallocation, and upload metrics in `BatchStats`

### Requirement: Instanced Skinned Crowds via Shared Bone-Palette Texture

The 3D renderer MUST batch compatible `SkinnedMesh` actors sharing geometry, material, and joint count into a single instanced draw reading per-instance skinning matrices from a shared bone-palette texture, with optional offline Vertex Animation Texture (VAT) playback for distant crowds.

#### Scenario: Animated character crowd collapses into one instanced skinned draw

- **WHEN** 32 animated `SkinnedMesh` entities share the same model geometry, material, and skeleton joint count
- **THEN** the renderer packs all 32 live joint palettes into rows of a shared float bone-palette texture and renders the crowd in one instanced draw call across color, shadow, and pick passes

#### Scenario: Actors exceeding maximum bone-palette texture height split cleanly across batches

- **WHEN** the active skinned crowd count exceeds the device's `maxTextureSize` row capacity
- **THEN** the renderer splits the crowd deterministically across multiple instanced batches without corrupting bone rows

### Requirement: Tight Bone-Envelope and Morph-Delta Frustum Bounds

The 3D renderer MUST compute conservative bind-space per-joint bounding spheres and maximum morph displacement bounds at model load time and update live world-space bounding spheres per frame for `SkinnedMesh` and morph-target meshes instead of disabling `frustumCulled` unconditionally.

#### Scenario: Off-screen animated character is frustum-culled accurately

- **WHEN** a `SkinnedMesh` character walks completely outside the camera frustum
- **THEN** its bone-envelope bounding sphere fails the frustum test and the renderer skips submitting it to the main color pass

#### Scenario: Character with extended limbs near frustum edge does not pop out

- **WHEN** a `SkinnedMesh` root pivot lies just outside the frustum while an animated arm or weapon extends inside the viewport
- **THEN** the union of live bone-envelope spheres intersects the frustum and keeps the mesh visible without popping
