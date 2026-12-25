# Spec Delta

## ADDED Requirements

### Requirement: Single-pass opaque rendering with demand-driven snapshot copy

When a spatial view contains translucent shaders, soft intersections or volumetrics that read opaque color or depth, the renderer SHALL draw opaque, masked and hashed geometry once into the primary linear target and populate the opaque snapshot via a GPU copy or resolve before drawing translucent consumers, incurring zero duplicate opaque shading passes.

#### Scenario: Opaque scene with soft particles and refraction lenses

- **WHEN** a 3D view containing 100 opaque props, ten overlapping refraction lenses and a depth-fading plume renders on WebGL2 and WebGPU
- **THEN** draw-call diagnostics record exactly one opaque pass per frame (matching an effect-free baseline for opaque draws), all lenses and plumes read the completed opaque color and depth, and output pixels match the reference within tolerance

### Requirement: Cross-backend atmosphere and decal normal parity

WebGPU spatial views SHALL execute the same analytical exponential height fog, distance start, additive fog attenuation, horizon sky-cubemap blending and directional shadow distance fade as WebGL2. Projected `Decal3D` normal maps SHALL perturb receiver normals on both WebGL2 and WebGPU without dropping normals or throwing missing-support errors on lit receivers.

#### Scenario: Height fog, horizon blend and normal-mapped decals across backends

- **WHEN** the same 3D valley scene with combined height-and-distance fog, a rotated sky cubemap, shadow distance fade, an additive beam and a normal-mapped ground decal renders on WebGL2 and WebGPU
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
- **THEN** the reversed-Z host eliminates distant z-fighting while decals, cutaways and depth gaps reconstruct accurate world positions identically on both depth conventions
