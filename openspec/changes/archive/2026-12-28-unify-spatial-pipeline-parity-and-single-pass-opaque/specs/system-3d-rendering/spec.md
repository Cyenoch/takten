# Spec Delta

## ADDED Requirements

### Requirement: Single-pass opaque rendering with demand-driven snapshot copy

When a spatial view contains translucent shaders, soft intersections or volumetrics that read opaque color or depth, the renderer SHALL draw opaque, masked and hashed geometry once into the primary linear target and populate the opaque snapshot via a GPU copy or resolve before drawing translucent consumers, incurring zero duplicate opaque shading passes.

#### Scenario: Opaque scene with soft particles and refraction lenses

- **WHEN** a 3D view containing 100 opaque props, ten overlapping refraction lenses and a depth-fading plume renders on WebGL2 and WebGPU
- **THEN** draw-call diagnostics record exactly one opaque pass per frame (matching an effect-free baseline for opaque draws), all lenses and plumes read the completed opaque color and depth, and output pixels match the reference within tolerance

#### Scenario: Transparent casters and foreground occlusion under MSAA

- **WHEN** a shadow-casting mesh has masked, hashed and transparent slots, ordinary glass precedes a refracting surface, and opaque geometry covers part of that surface
- **THEN** each eligible slot draws once per required shadow map and main color pass, the refracted color includes the masked and hashed slots and excludes the glass, and the foreground keeps its original depth coverage

#### Scenario: Per-view snapshot demand and screenshot reuse

- **WHEN** consumers request only color, only depth or both, and a viewport with helpers is captured twice at the same displayed step
- **THEN** the renderer transfers only requested inputs on the GPU, shares one budget charge between the view's consumers, refreshes helper-free inputs for the first screenshot and reuses them for the second
- **AND** a view with no eligible readers releases its snapshot and spends no capture budget

### Requirement: Cross-backend atmosphere and decal normal parity

WebGPU spatial views SHALL execute the same analytical exponential height fog, distance start, additive attenuation, horizon blending with the visible panorama or view clear color and directional shadow distance fade as WebGL2. Managed unlit programs SHALL retain ownership of their final color. Projected `Decal3D` normal maps SHALL perturb receiver normals on both WebGL2 and WebGPU without dropping normals or throwing missing-support errors on lit receivers.

#### Scenario: Height fog, horizon blend and normal-mapped decals across backends

- **WHEN** the same 3D valley scene with combined height-and-distance fog, a rotated equirectangular sky, shadow distance fade, an additive beam and a normal-mapped ground decal renders on WebGL2 and WebGPU
- **THEN** both captures match within declared pixel tolerances for fog density, horizon sky transition, additive attenuation, shadow fade and lit decal surface normals

### Requirement: Zero-recompile dynamic decal range updates

Spawning, moving or expiring projected `Decal3D` instances on a receiver SHALL update uniform range parameters without cloning receiver materials or triggering GLSL/WGSL shader recompilation once the receiver's active texture-slot layout is cached.

#### Scenario: Spawning and expiring footprints on terrain

- **WHEN** twenty sequential decals spawn and expire across a lit terrain receiver over sixty frames
- **THEN** shader compilation and material clone counters remain flat after the initial texture-slot layout warms up, and every active decal renders in authored order

### Requirement: Capability-gated reversed-Z depth precision

The spatial renderer SHALL enable reversed-Z depth (`near -> 1`, `far -> 0`, `GreaterEqualDepth`) on WebGPU and on WebGL2 devices supporting `EXT_clip_control` and 32-bit float depth attachments, while retaining standard depth transparently on unextended WebGL2 devices without changing visible scene geometry or depth-based effects.

#### Scenario: Distant coplanar surfaces and depth reconstruction across depth modes

- **WHEN** a perspective camera with `near = 0.1` and `far = 2000` views distant closely spaced roof and road surfaces, decals, cutaways and depth-fading plumes on a reversed-Z host and a standard-depth WebGL2 host
- **THEN** the reversed-Z host displays the nearer of two overlapping surfaces 1 cm apart at 1500 m in either submission order and picks that same surface
- **AND** both conventions reconstruct decal coverage, focus cutaways and depth gaps within the precision of their respective attachments

#### Scenario: First frame, held views and device replacement

- **WHEN** perspective and orthographic cameras render on low and high quality, a texture view holds its image, and the active graphics context is lost and restored
- **THEN** projection, culling, transparent ordering, directional shadow cascades and one-pixel picking use the active depth convention from the first frame, including after shader preparation or graphics recovery
- **AND** picks use the held projection until refresh, lost pictures expire, and a restored WebGL2 context without clip control or float depth renders with standard depth
- **AND** alternating spatial views and planar UI restores WebGL's default clip range and depth clear value for planar work
