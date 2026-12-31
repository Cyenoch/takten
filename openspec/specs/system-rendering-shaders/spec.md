# Rendering & Cross-Backend Shaders

## Purpose

`@takten/render` owns layers, materials, shaders, post effects, texture handles and render targets. Sprite, shape, text, light and particle systems supply draw data through its contract. PixiJS implements the default WebGL2 path and optional browser WebGPU. Mini-game rendering uses WebGL2.

## Requirements

### Requirement: Per-view ordering and culling

The system SHALL render each camera's eligible layers with stable sort keys. Y-sorted tiles and sprites share an ordering space. Sort groups remain contiguous. The system SHALL preserve position, culling and picking through pivots, trim, flips, parallax and interpolation and cull per view with conservative bounds for rotations and effects.

#### Scenario: Per-view ordering and culling case 1

- **WHEN** a test will draw a layered character behind tile foreground in the main view and a minimap
- **THEN** The character's parts stay contiguous with consistent occlusion. On a hit, flash appears on the first frame without an extra entity pass. Replaying the hit step does not double the burst or change the world hash.

#### Scenario: Per-view ordering and culling case 2

- **WHEN** a test will verify culling with large rotated sprites at each viewport edge and inspect real backend calls against draw and target-switch counters
- **THEN** Disabled passes add no submissions. Simulate context loss and verify assets and programs recover without stale handles.

### Requirement: Cross-backend shader contract

The system SHALL use a shared shader interface for GLSL and WGSL, including uniform and texture layouts, atlas coordinates, repeat sampling, color space and premultiplied alpha. Custom GLSL fragments begin with `precision highp float;`, immediately following the version line when present. The system SHALL report unsupported effects or shader errors with backend and asset names.

#### Scenario: Cross-backend shader contract

- **WHEN** a test will compare WebGL2 and WebGPU captures for atlas repeat, LUT sampling, blend modes, transparent render targets, masks and post passes
- **THEN** Compare atlas and standalone pixels using declared tolerances. On mobile, exercise shader coordinates above 256 pixels and verify finite output.

### Requirement: Batching and graphics recovery

The system SHALL batch compatible sprites and geometry and preserve compositing across normal and additive blending and offscreen targets. The system SHALL apply tint, flash and grouped effects coherently across descendants. Pool transient targets, regenerate resources after context loss, and warm shader variants before action begins where supported.

#### Scenario: Batching and graphics recovery

- **WHEN** a test will verify culling with large rotated sprites at each viewport edge and inspect real backend calls against draw and target-switch counters
- **THEN** Disabled passes add no submissions. Simulate context loss and verify assets and programs recover without stale handles.

### Requirement: Draw features and quality controls

The system SHALL support sprites, sequences, nine-slice, tiled and skinned meshes, filled and stroked geometry, text and ordered post passes and provide text layout, rich text, bitmap and dynamic fonts, typewriter reveal and reusable glyph storage. The system SHALL provide light masks, normal maps, shadow contours and declared quality settings and keep text readable when reducing world resolution and avoid oscillating quality on single-frame spikes.

#### Scenario: Draw features and quality controls

- **WHEN** a test will compare WebGL2 and WebGPU captures for atlas repeat, LUT sampling, blend modes, transparent render targets, masks and post passes
- **THEN** Compare atlas and standalone pixels using declared tolerances. On mobile, exercise shader coordinates above 256 pixels and verify finite output.

### Requirement: Presentation effects and particle budgets

The system SHALL keep visual particles and afterimages presentation-only. Simulation particles store relevant state in the Arena. The system SHALL distinguish world-space from emitter-space motion and use stable event identity for bursts. Budget lights, particles and offscreen passes and expose actual submission statistics.

#### Scenario: Presentation effects and particle budgets

- **WHEN** a test will draw a layered character behind tile foreground in the main view and a minimap
- **THEN** The character's parts stay contiguous with consistent occlusion. On a hit, flash appears on the first frame without an extra entity pass. Replaying the hit step does not double the burst or change the world hash.

### Requirement: Native WebGPU adoption gate

The system SHALL adopt a native WebGPU viewport only after a prototype demonstrates sprite rendering, picking, overlays, resize and teardown, real editor workloads demonstrate a viewport or refresh limitation, and the backend passes the same visual suite with documented differences.

#### Scenario: Native WebGPU adoption gate

- **WHEN** A native viewport candidate is evaluated
- **THEN** Adoption requires a working prototype, a measured viewport or display-refresh limitation and passing results from the shared visual suite.

### Requirement: Run-owned shape geometry

The system SHALL support releasable runtime mesh and outline definitions and explicit removal of instance sets. After release, a runtime definition's handle SHALL no longer resolve. An instance name SHALL be available for reuse after removal.

#### Scenario: Release transient geometry

- **GIVEN** entities using transient geometry and instance sets
- **WHEN** their owner despawns them and releases the geometry and sets
- **THEN** the released handles no longer resolve and a subsequent run can register an instance set with the same name.

### Requirement: Real-time particle bursts and ground contact

The particle service SHALL allow presentation code to play non-looping effects that age in real seconds and share the presentation particle budget. Lifted bursts SHALL draw above the ground and report the first ground contact of each living particle at its world position, once even when the particle bounces. The service SHALL keep bursts and contact callbacks outside simulation state.

#### Scenario: Burst during a pause

- **GIVEN** the game is held at zero time scale
- **WHEN** presentation code requests a burst
- **THEN** the effect emits, moves and expires while simulation time stays still.

#### Scenario: Lifted particle lands

- **GIVEN** a particle launched upward with vertical gravity and bounce
- **WHEN** it reaches the ground on its return
- **THEN** the callback reports the world position of the first ground contact and does not repeat on a subsequent bounce.

### Requirement: Presentation particle recipes

The system SHALL support code-defined particle textures from runtime handles. Particle effects SHALL support an optional silhouette outline and stretch along the current velocity based on speed.

#### Scenario: Runtime-textured particles

- **GIVEN** particles with a runtime texture, an outline, and velocity stretch
- **WHEN** the renderer draws them
- **THEN** their texture and silhouette appear with the correct opacity, and faster particles stretch further along their motion.

### Requirement: Burst playback overrides

The system SHALL apply per-burst count, launch speed, angular spread and size multipliers within the effect capacity and particle budget. Burst playback SHALL use real time by default and allow explicitly selecting scaled time.

#### Scenario: Reuse a burst recipe in slow motion

- **GIVEN** two bursts of the same effect with different playback options
- **WHEN** the simulation clock stands still
- **THEN** their authored overrides stay independent, real-time particles advance, and scaled particles remain at their positions.

### Requirement: Particle damping modes

An effect SHALL support linear damping as the default and an opt-in exponential mode. Linear damping SHALL reduce speed by a constant amount per second at a fixed damping value. Exponential damping SHALL multiply velocity by `exp(-damping * dt)` at each movement step, using the sampled nonnegative damping coefficient in inverse seconds. The shared kernel SHALL apply the mode deterministically.

#### Scenario: Different launch speeds with proportional drag

- **GIVEN** particles with different speeds and the same positive exponential damping
- **WHEN** they move for the same time with no forces
- **THEN** each retains the same fraction of its starting speed.

#### Scenario: Constant drag at different frame rates

- **GIVEN** a particle subject to constant exponential drag alone
- **WHEN** it moves for the same elapsed time in different frame intervals
- **THEN** it SHALL travel the same distance within floating-point precision.

#### Scenario: Constant gravity and drag at different frame rates

- **GIVEN** a particle subject to constant exponential drag and constant gravity
- **WHEN** it moves for the same elapsed time in different frame intervals
- **THEN** it SHALL reach the same position and velocity within floating-point precision.

### Requirement: Per-axis burst launch scaling

A presentation burst SHALL accept separate finite nonnegative X and Y launch velocity factors, each defaulting to one. The burst SHALL apply the factors along its particle space axes, after placement rotation for world-space effects. They SHALL compose with uniform speed scaling and apply to the initial launch vector. Equal seeds and inputs SHALL reproduce the same velocities.

#### Scenario: Flatten a rotated world-space burst

- **GIVEN** a world-space effect whose burst rotates launch toward the world Y axis
- **WHEN** the burst requests a Y factor of zero
- **THEN** the launch has no world Y velocity.

### Requirement: Runtime canvas pixel ratio cap

The renderer SHALL allow presentation code to set a positive, finite maximum canvas pixel ratio at runtime. It SHALL apply the cap immediately and on later explicit or platform-driven resizes. The effective ratio SHALL be at most the latest requested ratio, the runtime cap, and any applicable view budget. A cap change SHALL keep the logical canvas dimensions.

#### Scenario: Resize on a higher-density display

- **GIVEN** the renderer applies a runtime cap below the current display pixel ratio
- **WHEN** the platform reports a resize with a higher display pixel ratio
- **THEN** the logical viewport updates and the backing resolution continues to respect the runtime cap.

### Requirement: Shader warmup under browser timer throttling

When the host supports message tasks, shader warmup SHALL yield to other browser work without depending on recurring timers or display frames. Development and release starts SHALL both use this warmup.

#### Scenario: Release startup with throttled timers

- **GIVEN** a web release with a shader whose parallel link is initially pending and zero-delay timers that are delayed during warmup
- **WHEN** the shader link completes and the browser can display a frame
- **THEN** the game SHALL finish warmup and dismiss the start screen after drawing without waiting for the delayed warmup timers.

### Requirement: Authored presentation burst placement

A particle effect file SHALL accept `lift`, `velocityScaleY`, and `zIndex` as optional defaults for `Particles.burst`. Supplied per-burst fields SHALL take precedence, including individual lift fields. A caller MAY attach a ground-contact callback to inherited lift.

#### Scenario: A file drives lifted particles

- **GIVEN** a loaded effect file with lift and a Y launch velocity factor
- **WHEN** the effect plays with the same seed and placement as a burst with equivalent call options
- **THEN** both bursts follow the same rendered motion, including after a bounce.

#### Scenario: Two bursts use authored draw order

- **GIVEN** two effects with different authored z-indices on the same layer
- **WHEN** the bursts overlap
- **THEN** the higher effective z-index draws on top, with any explicit per-burst value taking precedence.

#### Scenario: A burst recipe is invalid

- **WHEN** a recipe supplies a nonpositive or unordered lift speed, gravity that gives an invalid flight time, bounce outside zero to one, negative or nonfinite `velocityScaleY`, or nonfinite `zIndex`
- **THEN** reading the recipe fails with the file and field location.

### Requirement: Authored placement in cue and entity particle playback

An effect played through `emitEffect` or `ParticleEmitter` SHALL apply authored `lift` and `velocityScaleY`. A cue SHALL take its z-index from the recipe unless the cue explicitly supplies one. An entity emitter SHALL add its component z-index to the recipe's z-index.

#### Scenario: A recipe is shared across presentation entry points

- **GIVEN** a loaded particle recipe with lift, a reduced Y launch factor, and a z-index
- **WHEN** a cue and an entity emitter play the recipe
- **THEN** both show the authored lift and launch motion and resolve the draw order using their own placement rules.

#### Scenario: An unsupported playback path receives a presentation recipe

- **WHEN** `SimParticles` or an `onDeath` child attempts to use a recipe with lift, a Y factor other than one, or a z-index other than zero
- **THEN** playback fails with a diagnostic identifying the effect and path.

### Requirement: Startup progress includes renderer preparation

Development and release start screens SHALL account for renderer preparation separately from file loading. Pixi shader warmup SHALL report progress based on completed warmup work, not elapsed time. The start SHALL report 100% only after drawing the game and immediately before dismissing the start screen.

#### Scenario: Warmup continues after scene files arrive

- **GIVEN** all startup files are available and the renderer has several drawables to warm up
- **WHEN** the renderer finishes warming some but not all of those drawables
- **THEN** startup progress SHALL advance as work completes without reaching 100%
- **AND** it SHALL reach 100% only after drawing the game.

### Requirement: Explicit unloaded particle effect diagnostics

`ParticlesApi.effects.get(handle)` SHALL return `undefined` for optional lookups while an effect is unloaded or failed, and `ParticlesApi.effects.require(handle)` SHALL return the loaded effect or throw an `Error` identifying the asset path, handle ID, and failure or load status. `ParticlesApi.burst`, `emitEffect`, and `SimParticles` SHALL never silently drop an unloaded effect and SHALL fail explicitly with both the asset path and handle ID.

#### Scenario: Unloaded or failed particle effect fails with path and handle ID

- **GIVEN** a particle effect handle whose asset has not finished loading or failed to load
- **WHEN** code calls `effects.require(handle)`, `burst(handle)`, or `emitEffect(world, handle)` followed by a frame
- **THEN** `effects.get(handle)` returns `undefined` while unloaded
- **AND** the explicit call or playback throws an error containing both the asset path and the handle ID.

### Requirement: Particle spread half-angle and burst override

Particle effect `spread` SHALL be defined and documented as a nonnegative half-angle in radians around `direction` (`Math.PI` covers a full 360° circle). `BurstOptions` SHALL accept an optional nonnegative finite `spread` half-angle in radians that overrides the authored `spread` and composes with `spreadScale`, rejecting negative or nonfinite values.

#### Scenario: Burst overrides authored spread half-angle

- **GIVEN** an effect with `spread: 0` and an effect with `spread: Math.PI`
- **WHEN** `burst` is called with `spread: Math.PI / 2` on the zero-spread effect and `spread: 0` on the full-circle effect
- **THEN** emitted particles respect the overridden half-angles and compose with `spreadScale`.

### Requirement: TypeScript particle recipes and composition

`@takten/particles` SHALL provide `defineEffect` and `extendEffect` as the canonical TypeScript-as-Data particle recipe API. `defineEffect` SHALL eagerly validate all parameters with field-path diagnostics and return a deeply frozen recipe carrying a frozen `source` snapshot and optional `name`. `extendEffect` SHALL merge overrides into a base recipe without mutating inputs and validate the result eagerly.

#### Scenario: Eager validation and frozen metadata on TS-as-Data recipes

- **GIVEN** invalid particle parameters such as `NaN`, negative burst counts, unordered `[min, max]` ranges, or unknown fields
- **WHEN** `defineEffect` is called with those parameters
- **THEN** `defineEffect` throws immediately with a diagnostic naming the effect and failing field path
- **AND** valid `defineEffect` recipes expose a deeply frozen `source` snapshot matching the authored configuration.

#### Scenario: Composing particle variants with extendEffect

- **GIVEN** a base particle recipe created with `defineEffect`
- **WHEN** `extendEffect` derives variants with shared color palettes, burst overrides, or partial `lift` / `collision` overrides
- **THEN** each derived recipe validates eagerly, inherits unspecified base parameters, and leaves the base recipe and override objects unmutated.

### Requirement: Synchronous registration of TypeScript particle recipes

`particlesPlugin({ effects })`, `ParticleEffects.register`, and `ParticleEffects.handle` SHALL synchronously register TypeScript-defined recipes without requiring `DataFiles` (`fetchText`). Registered recipes SHALL be ready before step 0 while resolving referenced `textures` through the asset registry.

#### Scenario: Synchronous registration and playback without JSON files

- **GIVEN** TS-defined recipes registered via `particlesPlugin({ effects })` or `ParticleEffects.register` without a `DataFiles` platform
- **WHEN** gameplay or presentation code resolves handles via `effects.handle` / `effects.register` and plays them through `emitEffect`, `ParticleEmitter`, `SimParticles`, or `Particles.burst`
- **THEN** the recipes are immediately loaded at startup, referenced texture assets are tracked in `assets.whenLoaded`, and playback succeeds without `.particle.json` loading.

### Requirement: Offscreen prefab portrait rendering and caching

The Pixi render backend SHALL provide `renderPrefabPortrait` and `PrefabPortraitCache` to frame a `CompiledPrefab` hierarchy into a cached ref-counted `RenderTexture` handle usable by UI `Image` nodes. Requests SHALL deduplicate by cache key, destroy unreferenced `RenderTexture`s on `release()`/invalidation/disposal without destroying shared textures, and fail explicitly on invalid descriptors, unloaded assets, empty bounds, or disposed renderers.

#### Scenario: Multi-child prefab framing, deduplication, invalidation, and disposal

- **GIVEN** a multi-child layered `CompiledPrefab` with transforms, trims, and component overrides
- **WHEN** `acquirePrefabPortrait` is called twice with structurally identical options/overrides, then one handle is released, and finally the second handle is released or invalidated
- **THEN** both acquisitions share the same `RenderTexture` handle framed to combined visual bounds, releasing one handle keeps the texture alive, and releasing or invalidating the last reference (or disposing the renderer) destroys the `RenderTexture` while leaving shared source textures intact.

#### Scenario: Invalid prefab, unloaded asset, or disposed renderer fails explicitly

- **GIVEN** a prefab portrait request with an unknown override entity, an unloaded visible texture handle, hidden/empty bounds, or a disposed `PrefabPortraitCache`
- **WHEN** `acquire` or `renderPrefabPortrait` is invoked
- **THEN** the call throws an explicit contextual error (`PrefabPortraitNotReadyError` for unloaded assets) without caching partial or corrupt textures.

### Requirement: Short bursts cost what they show

A non-looping particle effect without an emission rate SHALL end once its last burst has fired and none of its particles, trails or follow-up effects remain, even before its duration. Presentation bursts without an emitter or outline that share layer, z-index, blend mode, texture and compatible material bindings SHALL be submitted as one draw element that keeps each burst's position, tint and alpha.

#### Scenario: Sparks end with their particles

- **GIVEN** a non-looping effect with one burst at its start, short-lived particles, and the default duration
- **WHEN** its particles have expired
- **THEN** the effect has ended and no longer appears among the particle views, while an effect with a later burst still waits for it.

#### Scenario: Many bursts of one recipe

- **GIVEN** several bursts of one recipe with different positions and tints, and bursts of other textures or z-indices
- **WHEN** the frame is drawn
- **THEN** the bursts of the same recipe, layer and z-index share one mesh with each particle at its own position and colour, and the others are drawn apart.

#### Scenario: Material boundaries

- **WHEN** adjacent bursts share a compatible material with different per-particle colors, followed by an incompatible scene sampler and an intervening sprite
- **THEN** the compatible bursts retain their independent values in one draw element, the incompatible draw splits and the sprite keeps its authored order

### Requirement: Mixed view composition

A renderer with 3D enabled SHALL use one surface and frame schedule for texture views, ordered canvas views and screen layers. A 3D view SHALL depth-test within its own viewport, honor layer masks in both Worlds and supply its color to the existing post-effect sequence exactly once. Depth, scissor, blend, clear and camera effect state SHALL remain local to each destination and view.

#### Scenario: Overlapping views and screen effects

- **WHEN** a full 3D view has a post effect, a later 2D inset overlaps it and a screen label spans both
- **THEN** the inset replaces only its rectangle, the first camera effect applies only to its own picture and the label is drawn once above both before screen-wide effects

#### Scenario: Multiple spatial views

- **WHEN** two 3D views show the same animated model under different layer masks and camera poses, then reverse order
- **THEN** each view culls and shades independently, including geometry moved into view by deformation, and depth from the earlier view never hides the later one

### Requirement: Shared device and color ownership

A mixed frame SHALL use one presentation surface and one graphics device per generation. Each rendering stage SHALL enter with valid state, release its own resources and hand off completed textures on the device. A normal frame SHALL require neither CPU pixel transfers between stages nor a separate presentation loop. Linear lighting, tone mapping, output transfer and alpha association SHALL produce one correctly oriented, premultiplied picture for composition.

#### Scenario: Alternating renderers and device restoration

- **WHEN** a client initializes, alternates spatial and planar draws with texture uploads, scissor, masks and depth, then recreates its graphics resources
- **THEN** each capture agrees with isolated reference regions, including the first frame after restore, with a single presentation and zero graphics API errors

#### Scenario: Color and orientation at both boundaries

- **WHEN** a 2D target with asymmetric corners and translucent midtones is displayed on an unlit 3D plane at neutral exposure, then viewed through a transparent portrait on a 2D sprite
- **THEN** the corners retain their orientation, the midtones match the color-managed reference and edges over black and white show neither dark fringes nor duplicated alpha or output conversion

#### Scenario: Borrowed texture retirement

- **WHEN** a consumer closes, its source is sampled again by another view, and the owning target is finally released
- **THEN** the second view still samples valid pixels and the allocation retires exactly once after its last use

### Requirement: Spatial views as texture producers and consumers

A spatial camera SHALL support the existing named 2D texture destination, pixel size, clear alpha and update cadence. An earlier target SHALL be usable on a later spatial surface or a 2D sprite. Each sampled picture SHALL preserve color encoding and premultiplied coverage. The renderer SHALL prevent same-pass feedback.

#### Scenario: Transparent model portrait

- **WHEN** an animated model is drawn into a transparent target used by a sprite over light and dark backgrounds with updates every fourth frame
- **THEN** the first picture is available that frame, intervening frames hold it, due frames refresh it and edges retain correct coverage without double conversion

#### Scenario: Sampling an ordered target

- **WHEN** a 3D billboard samples an earlier 2D target and another drawable reads its own active destination
- **THEN** the billboard shows the earlier picture, the self-reading drawable is excluded only from that write and later eligible views still show it

#### Scenario: Target invalidation

- **WHEN** a frozen target is resized, reassigned to another World or camera, or restored on a new device
- **THEN** it refreshes once using the new identity, size and authored clear alpha before resuming its hold

#### Scenario: Ambiguous or cyclic producers

- **WHEN** a spatial target has competing writers or a dependency requests a later target or forms a cycle across views
- **THEN** the renderer reports the affected cameras and dependency path before drawing any of those targets

### Requirement: Spatial preparation, batching and recovery

Preparation SHALL account for requested 3D variants and report failures with the backend and affected asset or pass. Compatible instances SHALL batch without changing visible results across culling and submission strategies. Device loss SHALL invalidate affected resources and pending reads, then restore the latest complete scene through the selected recovery policy.

#### Scenario: Submission and update order

- **WHEN** two views and a post effect alternate geometry and texture updates between repeated draws on the same device
- **THEN** captures match the per-view reference within declared tolerances with no dropped, duplicated or stale instances or graphics validation errors

#### Scenario: Shader preparation failure

- **WHEN** a requested spatial material or post stage fails to compile during preparation
- **THEN** startup or reload reports the backend, asset or pass and actionable shader error, and a replacement never displaces a valid frame with a partial scene

#### Scenario: Loss while a model changes

- **WHEN** a device is lost with a model replacement and selection read in flight
- **THEN** the old read is invalidated, only the newest complete source reaches the recovered frame, targets and UI redraw correctly and the simulation step and hash are preserved

### Requirement: Evenly placed effect layers

A composition SHALL support a single placement and an evenly spaced array on a circle or ellipse. Each copy SHALL have a stable angular slot, an optional radial orientation, bounded seeded angular jitter and an optional time offset by slot. Placement SHALL preserve the referenced recipe's own particle shape, launch spread, lift, tint and draw order after declared overrides.

#### Scenario: Dust around a clear center

- **WHEN** a twelve-copy layer plays a one-particle recipe on an ellipse with radii 130 and 75, zero jitter and radial launch
- **THEN** the twelve centers occupy distinct equal-angle slots on that ellipse, each launch uses its slot angle and every center stays outside the subject

#### Scenario: Change a neighboring layer

- **WHEN** the same effect plays with jitter after a neighboring layer is inserted, moved or hidden at equal available capacity
- **THEN** each original copy keeps its angle, local start and random sequence, and jitter stays inside its assigned sector

### Requirement: Bounded effect cost

Composed and ordinary bursts SHALL share the presentation particle budget and priority rules. Quality reduction SHALL preserve the angular coverage of a simultaneous ring at its admitted count. The system SHALL expose requested and admitted work, culled output and recorded submissions, distinguishing estimates of screen coverage from measured draws and triangles.

#### Scenario: Six slots available at contact

- **WHEN** twelve one-particle copies with zero jitter start together and the active tier and priority allow six more particles
- **THEN** the six admitted copies cover a full turn in equal angular increments, all prior particles survive, the report accounts for six omitted copies and the simulation particle count is unaffected

#### Scenario: A second view and a cancelled tail

- **WHEN** compatible effects share a texture and layer, a second camera sees only some copies and one effect with a trail is cancelled
- **THEN** live particles count once across cameras, per-view submissions agree with the backend, compatible draws retain their ordering and the cancelled effect contributes no further work

### Requirement: Programmable effect materials

Authors SHALL be able to bind typed material graphs to sprites, particle quads, trails, beams, billboards, meshes and selected model slots. Graphs SHALL support texture and curve sampling, view angle, normals, math, masks, gradients, noise, UV flow, polar coordinates, dissolve, emissive color, alpha, refraction and depth fade. Inputs SHALL include time, attribute values and independent instance and event parameters.

#### Scenario: Isolate a shield's responses

- **WHEN** an author enables the rim, local distortion, moving caustics and trailing curtain separately and then together on one shield
- **THEN** each layer can be identified at its original phase, the rim follows view angle, distortion displaces the underlying pattern only inside its mask and fading restores that pattern without residual offsets

#### Scenario: Reuse a graph on moving output

- **WHEN** an energy graph drives a planar trail, a spatial ribbon and a meshed particle with different per-instance intensity and lifetime values
- **THEN** each fades from its own inputs, the texture follows its declared coordinates through atlas packing, and a binding missing a required surface attribute names the material and input

#### Scenario: Compare generated variants

- **WHEN** both graphics backends draw the same seeded material with large coordinates, translucent edges, a repeated map and a nearly grazing view
- **THEN** all samples are finite, color and premultiplied coverage meet declared tolerances and a failing generated expression identifies the project node or source line and backend

### Requirement: Shared view inputs for distortion and soft intersections

An effect requesting scene color or depth SHALL sample the completed input at a declared stage of its own view. Compatible consumers SHALL share the capture for that view, destination, stage and frame. Sampling SHALL respect viewport, scale, orientation, projection and visibility. A frame without such consumers SHALL incur no capture for them.

#### Scenario: Overlapping lenses

- **WHEN** ten overlapping lenses sample the same stage in a view with a moving checkerboard and a later HUD
- **THEN** diagnostics record at most one color capture at that stage, all ten use the same completed background, the HUD stays sharp and removing the lenses removes their capture cost even if ordinary sparks remain visible

#### Scenario: Resize an inset with soft particles

- **WHEN** a main camera and an inset have different near planes and resolutions, the inset is resized and a plume crosses solid geometry
- **THEN** the fade distance matches the declared world units in both views, distortion never samples outside its view and the first resized frame uses valid inputs

#### Scenario: A cyclic request

- **WHEN** a material requests a stage that would include its own write or depends on a later destination
- **THEN** preparation identifies the material, stage and dependency chain before any affected output becomes current

### Requirement: Shared particle output and measured cost

A single set of particle attributes SHALL drive multiple compatible visual outputs. Ordinary and composed effects SHALL share tier and priority limits for live instances, batches, trails, lights, geometry, fields, captures, history, program bytes and work. Diagnostics SHALL distinguish requested, admitted, dropped and culled copies, per-view draws and triangles, limiting resources, estimates, measured timings and unavailable counters.

#### Scenario: Reduce quality under load

- **WHEN** a glowing particle stream drives quads, trails and lights in two views while impact bursts compete with ambient work
- **THEN** particle state is counted once, lighting and trail costs are reported separately, lower-priority births yield first within the shared limits and the inspector attributes each omission to its layer and limiting budget

#### Scenario: Check timing provenance

- **WHEN** a device lacks timing queries or a batch contains draws from several layers
- **THEN** the report distinguishes unavailable GPU time and shared batch cost from measured layer time, labels estimated screen coverage and reconciles draw counts with recorded backend submissions

#### Scenario: Separate copies from submissions

- **WHEN** two compatible 25-copy bursts start on a low profile with 256 instance slots and 32 batch slots, then repeat with incompatible high-triangle models
- **THEN** the compatible run admits all 50 with remaining headroom, the costly run identifies the limiting resource and affected layers, and recorded draws and triangles reconcile with actual submissions per view

#### Scenario: Share the last slots

- **WHEN** ordinary ambient and composed secondary births compete with simultaneous impact rings for the remaining capacity
- **THEN** existing reservations count once, impacts win before secondary and ambient requests, admitted ring copies span the full turn and culled instances remain distinguishable from rejected births

### Requirement: Isolated per-material cascade shadow shading

Cascaded directional shadow lookup, texel-scaled normal-offset bias and cascade-border blending SHALL bind per material and per view without mutating shared global shader chunks, preserving full compatibility with `Atmosphere` shadow distance fade, `@spatial pbr` surface programs, multi-view rendering and device restoration on both WebGL2 and WebGPU.

#### Scenario: Two views with different cascade counts and atmosphere fade

- **WHEN** a main camera with three cascades and atmospheric shadow fade renders alongside a secondary overview camera with one cascade in the same frame on WebGL2 and WebGPU
- **THEN** each view evaluates its own cascade splits, texel-scaled normal bias and shadow fade cleanly, custom `@spatial pbr` surfaces receive matching cascaded shadows, and restoring a lost graphics device leaves no corrupted global shader templates

### Requirement: Clip-convention-agnostic depth reconstruction and decal uniforms

Spatial shaders reconstructing view or world positions from depth (`Decal3D`, `Cutaway3D`, `depthGap` and volumetric raymarching) SHALL map fragment and texture depth values according to the active backend's clip-space convention (`[-1, 1]` vs `[0, 1]`, standard vs reversed-Z). Receiver decal shader keys SHALL depend only on slot count and normal presence, never on dynamic projector index offsets.

#### Scenario: Reversed-Z and standard-depth shader parity

- **WHEN** decals, focus cutaways, soft particles and volumetrics execute under standard WebGL2 depth, reversed-Z WebGL2 (`EXT_clip_control`), and reversed-Z WebGPU
- **THEN** reconstructed world positions, decal boxes, cutaway depth tests and `depthGap` fade distances agree across all three paths with zero `NaN` or clipping inversions

#### Scenario: Independent focus depths and sampleable opaque depth

- **WHEN** a view projects multiple disjoint focus masks, including a surface behind one focus, and resolves opaque depth for transparent readers or a volume with and without multisampling
- **THEN** only fragments between their own focus and the camera open, including in a held pick and matching shadow
- **AND** the resolved depth preserves the device depth of a real sample, the cleared far plane and the direction of the camera ray from the near plane to the opaque surface

#### Scenario: Rebuilding a project with cached spatial shaders

- **WHEN** an unchanged shader using `depthGap` was cached by a compiler that assumed standard WebGL depth
- **THEN** the next build regenerates that shader using the active clip convention and a subsequent build can reuse the regenerated shader

### Requirement: Spatial reads count toward texture source activity

A spatial read of a cached texture, atlas region, sky or filtered environment SHALL count as use of the shared image for idle collection. Images without readers SHALL remain eligible for normal idle collection.

#### Scenario: Two views reuse cached images across collection

- **WHEN** either view samples a resident image before collection, including on the first frame after a pause
- **THEN** both views reuse the current pixels and lighting without another conversion or environment filter pass, and collection can release an idle image

#### Scenario: Capture a displayed view after a pause

- **WHEN** a screenshot replays a displayed view after the idle interval and collection runs before the next frame
- **THEN** the capture matches the displayed image and the next frame reuses the sky and filtered environment

#### Scenario: Collection is due before a later camera reads the environment

- **WHEN** a spatial frame or screenshot resumes after the idle interval and begins with a clear or a named target
- **THEN** scheduled collection waits until all views finish, keeps sources sampled by later cameras and releases idle sources during the same presentation

#### Scenario: Replace or unload an active image

- **WHEN** a source changes, its owner unloads it, or the device is restored
- **THEN** subsequent reads use the current image on the active device and superseded allocations retire after their final reader releases them

### Requirement: Spatial camera color and coverage

Spatial cameras SHALL process completed premultiplied linear scene color through admitted depth of field and Bloom, one combined exposure and one tone curve. Display effects SHALL respect authored order after this stage. Color adjustment, lookup tables and vignette SHALL preserve coverage and use one final sRGB output transfer before compositing. A camera with two active non-neutral tone curves SHALL fail with the camera and fields identified.

#### Scenario: Change exposure without changing the light source

- **WHEN** an HDR camera views patches of linear intensity 4 and 0.85 with a hard Bloom threshold of 1 and exposure changes
- **THEN** only the brighter patch seeds the glow in each frame and exposure affects the scene and glow together
- **AND** an LDR view reports a skipped HDR-only threshold and can draw Bloom with a reachable threshold

#### Scenario: Color table, vignette and transparency

- **WHEN** two cameras reverse the order of a color adjustment and a tinted vignette, using identity and non-identity horizontal strip LUTs at zero, partial and full intensity
- **THEN** red and green endpoints sample slice texel centers, adjacent blue slices interpolate and changing order changes the expected edge colors
- **AND** transparent black stays zero, coverage 0.25 and 1 composites correctly on black and white, and the UI stays independent of both effects
- **AND** an unavailable table is reported, an invalid layout identifies the camera and texture, and the first frame after loading uses the table

#### Scenario: One curve on a camera

- **WHEN** a spatial camera enables both environment ACES and a second color-adjustment tone curve
- **THEN** the camera reports the conflict and selecting either curve alone succeeds

### Requirement: Shared single-frame spatial quality decisions

WebGL2, WebGPU and native SHALL resolve the requested spatial anti-aliasing policy against the current view's effective geometric samples and quality tier. A refreshed view SHALL report actual samples, HDR, requested and active filtering and admitted or skipped effects with their reasons. A filter SHALL operate on the view's display color before screen UI, independently of previous camera poses.

#### Scenario: Single-sample motion and a cut

- **WHEN** a high-contrast diagonal moves across subpixel positions in single-sample auto mode, the camera cuts and an earlier sample is rendered again
- **THEN** low uses FXAA and medium and high use SMAA 1x, opaque and transparent edges receive fractional coverage and the repeated sample matches its original capture on that device
- **AND** the old silhouette leaves no trail after the cut

#### Scenario: Actual samples and explicit override

- **WHEN** a destination reader changes the effective geometry sample count from four to one and back on a medium-tier auto view
- **THEN** the view reports hardware MSAA, then SMAA, then hardware MSAA on the corresponding frames
- **AND** an explicit FXAA or SMAA request runs its filter regardless of geometric sample count and an off policy allocates no display filter

#### Scenario: Device-specific quality choice

- **WHEN** a player selects an explicit quality tier, then returns to automatic selection
- **THEN** the render contract exposes both the requested mode and the effective tier for the current device
- **AND** changing this presentation preference preserves simulation state and the current game save

#### Scenario: Resource pressure

- **WHEN** multisampled views compete for an additional depth pass and the final view exceeds its scene-input budget
- **THEN** the last view reports the skipped depth operation, retains its color effects and never samples another view's depth
- **AND** removing a reader makes the newly admitted effect visible on its next refresh

### Requirement: Signed scene depth and explicit unlit tint

An unlit spatial surface SHALL be able to sample opaque view depth at normalized top-left coordinates relative to the current fragment in world units. The current pixel's `depthGap` SHALL retain its nonnegative result. Reading `surfaceTint` SHALL give the surface control of linear RGB modulation while preserving host coverage and alpha handling.

#### Scenario: The neighboring opaque surface is closer

- **WHEN** the same shader samples a post in front of the current fragment and a bed behind it with perspective or orthographic projection
- **THEN** `sourceGap` reports a negative distance to the post and a positive distance to the bed in each projection
- **AND** the material declares the depth read independently of reading scene color

#### Scenario: A custom reflection is brighter than its base

- **WHEN** the surface combines its material and vertex RGB with incident light using `surfaceTint`
- **THEN** the renderer applies the shader's composed RGB once with the original material and vertex opacity
- **AND** the compiler rejects these unlit inputs on an opaque PBR surface

### Requirement: Spatial lighting resources across devices

WebGL2, WebGPU and native wgpu SHALL shade the same authored lighting inputs in linear space within published device and quality limits. A renderer SHALL keep light lists, shadow coverage and probe samples scoped to the receiving view, targets and device. Runtime toggles SHALL avoid recompiling physical materials when the shader layout stays fixed. Allocations and uploads SHALL be measurable and released with their owner.

#### Scenario: Swapping differently sized views

- **WHEN** two cameras with different layers, projection, viewport rectangles and targets alternate, and their order changes on the next frame
- **THEN** each retains the same direct and indirect result as an isolated capture, for conventional or reversed depth, and no previous-view data remains after retirement

#### Scenario: Dense lamps on a small device

- **WHEN** a view contains more lights than a single mask word and integrates local shadows, decals, environment and material maps
- **THEN** supported layouts stay within hardware limits, all admitted lights are evaluated in the relevant regions and unavailable capabilities have explicit diagnostics

#### Scenario: Static and dynamic depth overlap

- **WHEN** a static edge and moving geometry cover complementary parts of a filter footprint
- **THEN** each shadow tap uses the nearest valid occluder before filtering and samples stay within the correct light face

### Requirement: Per-view exterior distance and composition

WebGL2, WebGPU and native views SHALL preserve pixel-accurate nearest surface locations and selection identity through the outline distance transform. Sampling SHALL stay within each view and respect standard and reversed depth. The result SHALL blend with premultiplied output after tone mapping and before camera display effects and the HUD. The pass SHALL share the view's depth and pose work and avoid CPU readback.

#### Scenario: HiDPI and split views

- **WHEN** two adjacent views draw a twelve-pixel outline at coordinates above 256 and at the viewport boundary
- **THEN** the line has a smooth one-pixel outer falloff and rounded corners, stays inside each picture and reaches its full width on straight edges on both Web renderers
- **AND** a transparent portrait composited on light and dark backgrounds retains the authored color and coverage

#### Scenario: Release and restore

- **WHEN** an active view changes size, a second target holds a previously outlined image, and the renderer is recreated
- **THEN** each refreshed view reflects its current selection and dimensions, and the held picture retains its previous display until invalidated or refreshed
- **AND** the physical resource report includes the live selection targets and releases them when their owners retire

#### Scenario: No visible candidates

- **WHEN** a view draws with no eligible selected geometry
- **THEN** it incurs no selection draws, distance-transform passes or selection target allocation

### Requirement: Retained HUD vector rendering

Authors SHALL be able to draw arcs, sectors, dashed strokes, filled paths with nonzero or even-odd winding, polylines and fitted stroke icons. Positive sweep SHALL run clockwise in radians. Empty and complete turns SHALL remain distinct. Invalid commands, bounds and budgets SHALL produce located errors. Reports SHALL expose rebuilds, upload bytes, layout and text measurement counts.

#### Scenario: Draw an empty and a complete ring

- **WHEN** one viewport displays zero and full sweeps, a moving dashed sector and enough shapes to exceed one buffer
- **THEN** empty coverage stays clear, the full ring closes, dash phase advances and batch splits preserve order and edge coverage across high-density views

#### Scenario: Compile a curved icon and hole

- **WHEN** an author uses relative and absolute lines, curves and arcs with a non-square view box and nested filled contours
- **THEN** the stroke icon fits 24 by 24 units without distortion within 0.125 UI unit chord error, and filled vectors obey the chosen winding rule

#### Scenario: Reject path data

- **WHEN** a path contains an invalid command or exceeds its segment budget, or a ring has an invalid radius
- **THEN** the diagnostic gives the source, command and character position or offending property, and the applicable limit before replacing valid geometry

### Requirement: Shadowed text group opacity

Group opacity SHALL apply once to the combined shadow and glyph coverage. An ordinary isolated shadowed label SHALL need no additional render target. Overlaps or filters needing isolation SHALL preserve group semantics and report each required group's node, reason and bytes. Explicit cascade opacity SHALL retain its per-item behavior.

#### Scenario: Half-opacity label

- **WHEN** a single ordinary shadowed label at opacity 0.5 is composited over black, white and transparent backgrounds
- **THEN** each channel matches an isolated group reference within 2/255 and the additional target count is zero

#### Scenario: Overlapping glyphs and blur

- **WHEN** a complex blur or overlapping group needs isolation and an adjacent label requests cascade
- **THEN** the first agrees with the isolated reference, its group memory and reason are visible, and the second retains the requested per-item result

### Requirement: Leased spatial attachments

Published versions SHALL remain readable through the last eligible sampler, held target, pick and in-flight submission. Only compatible storage with nonoverlapping use SHALL be reused. Failures SHALL retire unfinished outputs and preserve a valid prior publication or explicitly report unavailability. Device loss SHALL invalidate its generation.

#### Scenario: A held portrait overlaps its refresh

- **WHEN** two consumers and a pending pick retain a portrait while its camera refreshes, changes size and then loses the device
- **THEN** earlier readers observe the exact held image until invalidation, stale reads report their generation and recovery publishes only the latest complete description
- **AND** a failed refresh never exposes partial pixels or leaks temporary attachments

#### Scenario: Measure a steady offscreen pass

- **WHEN** a 256 by 256 single-sample target with one ordinary custom pass and no other inputs runs for 600 warmed frames
- **THEN** it uses at most two full color writes per refresh plus a separate final screen composite, with zero framebuffer creations or deletions during the steady interval
- **AND** after 50 scene cycles, disconnection, recovery and final disposal, surviving resources return to the matched baseline

#### Scenario: Rebind equal-size attachments

- **WHEN** two same-size targets alternate distinct attachments, faces or mip levels with a planar inset on the same device
- **THEN** the correct subresource is sampled every time and depth, blend, winding, clear color, orientation, viewport and scissor agree with isolated captures

### Requirement: Role-aware texture residency

Compatible ordinary eight-bit color sources SHALL share device storage with independent sampler state. Required atlas or alpha conversion SHALL reuse one compatible result per source revision and role. Reports SHALL separate base, mip, transient and environment bytes and preserve color, data and coverage semantics.

#### Scenario: Share a large color texture

- **WHEN** multiple materials sample one standalone 4096 by 4096 eight-bit RGBA color image with different wrap modes
- **THEN** its resident base costs at most 64 MiB and its complete mip chain including the base costs at most 86 MiB without changing either sampler

#### Scenario: Update a rotated atlas frame

- **WHEN** an asymmetric trimmed and rotated translucent region is updated while another view samples the previous version and a mask uses raw data
- **THEN** both revisions preserve orientation and coverage over light and dark backgrounds, mask values remain raw and the old conversion retires after its last read

### Requirement: Spatial material program inputs

Spatial materials SHALL declare lighting, map, normal and view reads. Lit results SHALL supply surface channels before common lighting, shadow, fog and exposure. A color reader SHALL sample only a completed background stage. Material changes SHALL follow their owning entity, slot and generation.

#### Scenario: Read the writing attachment

- **WHEN** an opaque program reaches its own color through a helper or an unsupported required material variant
- **THEN** preparation identifies the source and failed dependency or limit before publication, while eligible transparent readers share the frozen background

#### Scenario: Rebind a shield

- **WHEN** a billboard or mesh changes its program during a timed effect and its previous owner is recycled
- **THEN** the new binding receives its own map, time and inputs and the old writer cannot affect the replacement

### Requirement: Spatial blend and submission order

Surfaces, billboards, particle materials and spatial effects SHALL support normal, add, multiply, screen, erase and subtract with straight or premultiplied sources. Blending SHALL use linear premultiplied values and preserve view isolation. Transparent draws SHALL depth-test without depth writes and batch only compatible contiguous spans of the globally sorted view. Masked fragments passing cutoff SHALL write depth.

#### Scenario: Compare both source encodings

- **WHEN** each mode draws over opaque and translucent destinations with premultiplied channels S and D and coverage a and b
- **THEN** normal gives S+D(1−a), add S+D, multiply S·D+S(1−b)+D(1−a), screen S+D−S·D, erase D(1−a) and subtract max(D−S,0) within target quantization
- **AND** alpha is b(1−a) for erase and a+b(1−a) otherwise, both encodings agree and erase leaves other views intact

#### Scenario: Interleave glass and sparks

- **WHEN** 98 overlapping transparent objects alternate two materials between masked and additive draws under opposite cameras
- **THEN** each capture and contributing pick matches individual depth-sorted draws with stable identity ties, and the report distinguishes instances, submissions and reasons for splitting

#### Scenario: Unsupported translucent target equation

- **WHEN** a selected blend needs destination data unavailable through fixed blending
- **THEN** the graph supplies a valid completed destination or reports the unsupported material and profile before publication

### Requirement: Shadow admission by 2D view

Only lights able to affect a visible receiver layer within the current view SHALL compete for that view’s shadow budget. Ties SHALL resolve consistently across view order, repeated frames and resource reuse.

#### Scenario: Flood a hidden layer

- **WHEN** a camera sees one weak light behind a wall and a hidden layer gains 16, 32 or 64 stronger lights at the respective low, medium or high budget
- **THEN** the wall shadow and exposed reference pixel match the isolated view on WebGL2 and WebGPU

#### Scenario: Reverse a split view

- **WHEN** a minimap and two opposing cameras render in reverse order to shared and separate targets while a door opens and closes
- **THEN** each matches an isolated render at that door state and equal-priority lights keep their selection

### Requirement: Visible material coverage in the normal buffer

A lit sprite SHALL contribute normals according to its final per-pixel coverage after material sampling, opacity, transforms, clipping and masks. Normal blending SHALL preserve underlying surfaces at zero coverage and follow the declared compositing rule at fractional coverage.

#### Scenario: Reveal a textured background

- **WHEN** a foreground material outputs zero opacity over two distinctly lit normal samples
- **THEN** both pixels match a hidden sprite and a zero-alpha sprite independently on each backend at medium and high quality

#### Scenario: Scrub a masked edge

- **WHEN** a mirrored and rotated foreground with a cutout passes through zero, half and full coverage over a second layer
- **THEN** holes retain the background, full pixels show the foreground orientation and intermediate values match a reference composition without a rectangular fringe

### Requirement: Order-preserving mixed 2D batches

The renderer SHALL keep original draw order while batching eligible unshaded and parameterized sprites with compatible bindings. Diagnostics SHALL locate each split by view, sequence, resource, entity and reason, including an explicit reason for ineligible programs.

#### Scenario: Interleave one compatible treatment

- **WHEN** 500 of 4,000 moving sprites use the same compatible treatment every eighth slot at 1280 × 720 with 2,000 particles and bloom
- **THEN** on each backend the mixed frame uses at most 32 more draws than the contiguous control and preserves the ordered reference pixels

#### Scenario: Alternate two sources

- **WHEN** 2,000 shaded sprites alternate between two compatible resident textures with capacity for both
- **THEN** draws exceed the one-source control by at most eight, with no source swaps or leaked uniforms

#### Scenario: Cross a real barrier

- **WHEN** overlapping translucent actors cross in Y order around a clip, additive blend, destination read and independent shader
- **THEN** the ordered reference and batched frame agree at intersections and the frame report accounts for every additional split

### Requirement: Reusable lit sprite surfaces

A character SHALL support separately addressable surfaces with color, normal, emissive and mask inputs. Reusable outline, dissolve, distortion and hit treatments SHALL declare compatible inputs, coverage and quality alternatives.

#### Scenario: Change clothing under a moving light

- **WHEN** an actor with cloth and metal surfaces changes skin, flips and crosses a moving occluder while an outline and hit treatment overlap
- **THEN** each part retains its intended orientation and response, transparent holes reveal the correct background and unrelated instances keep their original material

#### Scenario: Select a reduced profile

- **WHEN** a treatment needs a scene sample unavailable on the target
- **THEN** the chosen declared variant shows its visual and resource differences or preparation identifies the missing input before publishing

### Requirement: High-Precision Atmospheric LUT Shaders Across Backends

Procedural physical sky and aerial-perspective shaders MUST declare `precision highp float;` on WebGL2 and produce consistent atmospheric transmittance, multi-scattering, sky-view, and froxel aerial-perspective results across WebGL2 and WebGPU.

#### Scenario: Non-linear sky-view parameterization avoids horizon banding

- **WHEN** the sky-view pass renders the horizon region at grazing elevation angles
- **THEN** the shader evaluates the non-linear latitude parameterization in `highp` floating point so horizon gradients remain free of precision stepping and `fp16` overflow

#### Scenario: Aerial perspective gracefully degrades when 3D float textures are unsupported

- **WHEN** a host lacks half-float 3D render targets for the aerial-perspective froxel LUT
- **THEN** the renderer falls back to analytical horizon height scattering evaluated from the transmittance LUT while preserving the sky-view backdrop

### Requirement: Numerically Guarded Parallax-Corrected Box Projection

Shaders evaluating box-projected `ReflectionProbe3D` reflections MUST execute ray-box intersection in `highp` and guard near-zero reflection direction components against division-by-zero, `+Inf`, and `NaN`.

#### Scenario: Axis-aligned reflection vector produces finite box intersection

- **WHEN** a glossy surface reflects a ray parallel to one or two local faces of a `ReflectionProbe3D` bounding box
- **THEN** the box-projection routine clamps reciprocal direction denominators with a finite epsilon and produces a valid, normalized cubemap lookup vector without `NaN` artifacts

### Requirement: Finite rectangular light integration

WebGL2 and WebGPU SHALL evaluate rectangular diffuse, specular and clearcoat lighting using Linearly Transformed Cosines. The lookup SHALL use the true view angle. At normal incidence the integration basis SHALL remain finite. Each device SHALL account for its selected pair of linearly sampled LTC textures and restore that pair after device replacement.

#### Scenario: Front-facing orthographic receiver

- **WHEN** the surface normal is parallel to the view direction and a rectangular emitter faces the receiver
- **THEN** the highlight retains finite positive intensity and follows the emitter dimensions, including on a clearcoat layer

#### Scenario: Recreate an active lighting device

- **WHEN** a device with active panels is replaced
- **THEN** the first restored view matches the original lighting and resource accounting retains only the current device's pair of textures

#### Scenario: WebGPU devices with different filtering capabilities

- **WHEN** two devices in one page render the same panel and only one enables `float32-filterable`
- **THEN** each device uploads exactly two LTC textures using its own filtering capability and preserves the panel's contribution in either creation order

### Requirement: High-precision cluster lookup at projection boundaries

A clustered fragment shader SHALL use high precision for the viewport and positive view-space depth lookup. Clamp each index to the grid. Orthographic projections SHALL use linear depth bands and perspective projections SHALL use logarithmic bands. Every admitted point or spot that can illuminate a receiver SHALL survive candidate selection.

#### Scenario: Standard and reversed depth

- **WHEN** a perspective view with 256 distributed local lights renders with standard and reversed depth
- **THEN** both depth conventions light the same pools and agree with the direct reference

#### Scenario: View boundary

- **WHEN** a receiver projects to a viewport corner at either clip plane
- **THEN** the selected tile and depth band are finite and in bounds, including the last bit of the last light word

### Requirement: Directional diffuse irradiance at partitions

A lit surface sampling a `LightProbeVolume3D` SHALL evaluate nine signed RGB coefficients with visibility-weighted trilinear interpolation at high precision. Geometric visibility SHALL reject contributions across separating surfaces. Clamp negative irradiance after evaluation and preserve the existing indirect lighting when every sample is blocked. WebGL2 and WebGPU surfaces with an active `lightMap` SHALL exclude the probe contribution.

#### Scenario: Move a skinned receiver between rooms

- **WHEN** a skinned actor crosses an open partition between two parts of one probe volume
- **THEN** its diffuse bounce varies continuously with world position
- **AND** closing the partition blocks contributions from the far side even on a normal-mapped receiver

#### Scenario: Signed L2 lobes

- **WHEN** an L2 term contributes opposite signs in two color channels
- **THEN** the positive channel retains its bounce and negative ringing cannot reduce existing ambient light

### Requirement: High-Precision Receiver-Plane Depth Bias

Shadow-receiving fragment shaders MUST evaluate receiver-plane depth bias (`dZ/dU`, `dZ/dV`) in `precision highp float;` from light-space coordinate screen derivatives, clamping degenerate grazing Jacobians to prevent self-shadowing acne without introducing Peter Panning.

#### Scenario: Steep grazing receiver stays free of shadow acne and light detachment

- **WHEN** a shadow-receiving plane tilts to an 80-degree grazing angle relative to the light direction
- **THEN** receiver-plane depth bias offsets each PCF/PCSS tap along the receiver tangent plane with finite Jacobian clamping so neither striping acne nor detached contact seams appear

### Requirement: Guard-Band-Clamped Atlas PCSS Sampling Across Backends

PCSS blocker search and variable-radius PCF sampling MUST clamp all shadow UV offsets strictly inside the active atlas tile's `[uvMin, uvMax]` guard band across WebGL2 and WebGPU so wide penumbra kernels never bleed into adjacent shadow tiles.

#### Scenario: Maximum penumbra near tile edge never samples neighboring light shadow

- **WHEN** a receiver projects within 2 texels of a shadow atlas tile border under maximum PCSS penumbra radius
- **THEN** both blocker search and PCF filter taps clamp inside `[uvMin, uvMax]` and never read depth values belonging to an adjacent cascade or light tile

### Requirement: Exact sRGB transfer and firefly-free 13-tap Bloom

Linear HDR post-processing stages SHALL convert between linear and display sRGB using exact IEC 61966-2-1 EOTF/OETF equations instead of `pow(2.2)` approximations. `BloomPass` SHALL apply 4-group partial Karis luminance weighting on its initial prefilter downsample to suppress sub-pixel HDR fireflies and SHALL use a 13-tap overlapping downsample filter across both WebGL2 and WebGPU.

#### Scenario: Moving sub-pixel HDR specular highlight under Bloom

- **WHEN** a single bright linear specular pixel (`luminance = 40.0`) translates by half a pixel across frames through `BloomPass` on WebGL2 and WebGPU
- **THEN** bloom intensity remains temporally stable without firefly popping or pulsing, midtone post-pass color transfer matches exact sRGB within 1 LSB, and both backends agree within declared tolerance

### Requirement: FP16-Safe WBOIT Accumulation and Resolve Equations

WBOIT fragment and resolve shaders MUST declare `precision highp float;` on WebGL2, clamp depth-alpha weights inside safe `RGBA16F` dynamic range, and divide accumulated color by clamped weight without `NaN` or `Inf` overflow.

#### Scenario: Extreme near and far depths stay finite in RGBA16F accumulation

- **WHEN** a WBOIT fragment renders at `0.05 m` or `500 m` camera distance with alpha near `0.0` or `1.0`
- **THEN** the depth-alpha weight is clamped within `[1e-2, 3e3]` in `highp` so neither the `RGBA16F` accumulation buffer nor the resolve division produces `NaN`, `+Inf`, or black pixels

#### Scenario: Revealage target composites accurately with premultiplied linear output

- **WHEN** the WBOIT resolve pass composites `accum` and `revealage` over the linear opaque buffer
- **THEN** pixels with `revealage == 1.0` leave the opaque background untouched and pixels with layered translucency preserve premultiplied linear alpha invariance

### Requirement: Energy-Conserving Opaque Mip Pyramid and Shader Access

The opaque background pyramid filter MUST use a firefly-safe, symmetric separable or Kawase blur kernel in linear HDR space and expose optional blurred background sampling (`sceneColorLod`) to managed `@spatial` shaders.

#### Scenario: Managed spatial shader samples roughness-blurred opaque background

- **WHEN** a `@spatial` shader declares opaque color input and calls `sceneColorLod(uv, lod)`
- **THEN** both GLSL ES 3.00 and WGSL lowerings sample the mipmapped opaque pyramid with explicit LOD clamping and trigger pyramid generation for that view

### Requirement: High-Precision Bitmask SSIL and Cross-Bilateral Denoising

Visibility-bitmask SSIL and bent-normal GTAO shaders MUST declare `precision highp float;` and `precision highp int;` on WebGL2, use exact 32-bit unsigned bitmask sector operations (`uint`), and weight cross-bilateral upsampling by both linear depth and normal similarity to eliminate light leaks across geometry edges.

#### Scenario: Bitmask shift operations stay free of undefined 32-bit shift overflow

- **WHEN** a horizon sector spans zero or all 32 bits of a hemisphere slice
- **THEN** sector bit-count and shift indices clamp strictly within `[0u, 31u]` so WebGL2 and WebGPU produce identical bitcounts with zero undefined shift behavior

### Requirement: Specular-Isolated Separable SSS Kernel

Separable screen-space SSS shaders MUST scatter only the diffuse irradiance buffer (adding specular radiance strictly after scattering) and attenuate kernel taps across depth discontinuities exceeding `subsurfaceRadius` so foreground skin never bleeds into distant background pixels.

#### Scenario: Depth jump at cheek silhouette prevents background color bleed

- **WHEN** the separable SSS filter steps across the silhouette edge between a lit cheek and a dark distant wall
- **THEN** depth-aware tap weights fall to zero across the discontinuity, preventing haloing or background color bleeding

### Requirement: Soft-Particle Depth Fade with Standard-Z and Reversed-Z Parity

When `softDepthRange > 0`, 3D particle fragment shaders MUST read the single-pass opaque depth texture in `highp`, reconstruct linear view-space depth consistently across standard-Z and reversed-Z projections, and fade fragment coverage smoothly over `[0, softDepthRange]`.

#### Scenario: Smoke billboard intersecting a floor fades smoothly without hard clipping

- **WHEN** a billboard with `softDepthRange: 0.6` intersects an opaque floor plane
- **THEN** fragment alpha attenuates smoothly toward zero as linear depth gap approaches `0.0 m` and reaches full alpha beyond `0.6 m` on both WebGL2 and WebGPU

#### Scenario: Soft particles degrade cleanly when opaque depth capture is budget-skipped

- **WHEN** a view's opaque capture budget (`effectLimits[tier].scenePasses`) skips depth capture
- **THEN** soft particles render with standard depth testing without reading an unbound depth texture and record the skipped input in view diagnostics

#### Scenario: Ordinary particles and hidden soft particles incur no extra capture

- **WHEN** no visible output requests a positive soft-depth range and the view has no other opaque input consumer
- **THEN** the view renders with ordinary depth testing and retains no sampled opaque target

#### Scenario: Screenshots reuse the completed view input

- **WHEN** a screenshot repaints the same frame repeatedly, including after shader preparation
- **THEN** each camera uses its own completed opaque input or its original budget-skip decision
- **AND** a new frame, a replacement camera, a resized target or a new device cannot consume stale depth

#### Scenario: Editor helpers are excluded from screenshot inputs

- **WHEN** the displayed frame contains helper geometry in some views and the first screenshot removes it
- **THEN** only admitted opaque inputs drawn with helpers are redrawn to remove the helper color and depth
- **AND** subsequent screenshots reuse the cleaned inputs, preserving the frame's budget and any previous skips

### Requirement: Sub-UV Flipbook Cross-Fade and Flow-Map Blending

Standard 3D particle shaders MUST support dual-frame sub-UV flipbook sampling with fractional frame interpolation and optional motion-vector flow-map UV warping in `precision highp float;` across WebGL2 and WebGPU.

#### Scenario: Fractional flipbook cursor blends adjacent frames seamlessly without edge bleeding

- **WHEN** a particle samples fractional frame `3.4` on a `4x4` flipbook atlas with `flipbookBlend: true`
- **THEN** the shader clamps sub-tile UVs inside half-texel tile insets and blends frame `3` and frame `4` by `0.4` (warping both samples along flow vectors when `flowMap` is bound) with zero neighbor-tile bleeding

### Requirement: Translucent Wrap and Forward-Scattering Shading for Lit Particles

Lit 3D particle shaders MUST support an optional translucency/wrap factor that softens Lambertian self-shadowing and adds Henyey-Greenstein forward scattering from the primary directional light for volumetric-looking smoke and dust plumes.

#### Scenario: Back-lit smoke plume exhibits bright rim scattering without turning flat black

- **WHEN** a lit smoke billboard with positive wrap and forward-scatter strength sits between the camera and the primary directional light
- **THEN** the shaded smoke receives smooth wrap diffuse fill and directional forward-scatter brightening on both WebGL2 and WebGPU

### Requirement: Instanced picking and terrain vertex-morphing shader parity

Instanced ID picking (`tkPickId` per-instance attribute) and continuous `Terrain3D` vertex morphing (interpolating fine-to-coarse position and normal targets with the same per-view weight in each vertex pass) SHALL execute identically on WebGL2 and WebGPU in `highp` while preserving exact depth, shadows and displayed-frame picking.

#### Scenario: Morphed terrain shadow and pick alignment across backends

- **WHEN** a morphed `Terrain3D` tile halfway through its LOD morph factor (`morph = 0.5`) casts/receives shadows and receives a displayed-frame pick query on WebGL2 and WebGPU
- **THEN** the rendered surface, shadow depth and picked pixel agree on the exact morphed vertex elevation with zero backend divergence

### Requirement: Linear spatial post stages

Each spatial view SHALL process premultiplied linear RGB and linear coverage at every quality tier. Scene programs SHALL precede Bloom, then one exposure and tone mapping operation, display-linear programs and one sRGB transfer. Entries within a stage SHALL sort by order, stable part and full identity. A published texture SHALL identify its encoding and alpha association. UI composition SHALL preserve its own exposure.

#### Scenario: Highlight before exposure

- **WHEN** a high-tier HDR camera draws intensities 4 and 0.85 through fog, Bloom at threshold 1 and a display hit tint
- **THEN** only the brighter patch seeds Bloom, changing scene order affects the expected intermediate and the hit tint never feeds Bloom

#### Scenario: Compare coverage across tiers

- **WHEN** two views publish asymmetric gray patches at 0.006, 0.18 and 0.85 with coverage 0, 0.25 and 1 through a held portrait under equivalent mapping
- **THEN** the oriented premultiplied result differs from the high-tier reference by at most 3/255 per RGB channel outside the dark quantization interval, transparent black stays zero and the HUD receives no extra transfer
- **AND** the report gives dark errors separately against half a linear quantization step converted to display units

#### Scenario: One inexpensive target

- **WHEN** a warmed 256 by 256 single-sample target runs one pointwise custom pass with no auxiliary reads for 600 frames
- **THEN** each refresh uses at most two full color writes excluding final screen composition, with zero framebuffer creations or deletions and zero depth copies

### Requirement: Camera post inputs and updates

Authors SHALL be able to attach independently enabled and scaled effects to a camera or its explicitly bound children. Color, depth and world position SHALL refer to that view's completed input and actual projection. Parameter commits SHALL publish a coherent set in the same frame. A retired binding SHALL reject further writes.

#### Scenario: Reproject a roof

- **WHEN** orthographic and perspective cameras draw offset split views at DPR 1 and 2 with scaled post stages
- **THEN** reconstructed roof positions project within half a target pixel of their samples and clear depth or degenerate homogeneous positions return invalid
- **AND** removing the last depth reader removes the associated copy

#### Scenario: Change two independent passes

- **WHEN** two children share a shader, one commits new values, an idle commit follows and the first binding is then released or invalidated by replacement or restore
- **THEN** only the selected pass changes together on that frame, the idle commit uploads nothing and a stale write reports the owner and binding

### Requirement: Independent spatial resolution and samples

A camera SHALL support fixed or adaptive world resolution under DPR and pixel limits, independent pass scales and physical named-target sizes. Sampling SHALL use a supported 1, 2 or 4 samples within budget. Reports SHALL identify actual dimensions, sample count, resolves, costs and downgrade reasons. Logical projection, pointer coordinates and UI density SHALL be independent of world scaling.

#### Scenario: High density and adaptation

- **WHEN** a high-tier canvas requests 5412 by 3044 pixels, has one timing spike, then sustains load above its adaptive threshold
- **THEN** world pixels stay at or below 4.2 million, the spike alone causes no scale change, sustained load lowers scale and the same UI text bounds and pointer still align with the ray

#### Scenario: Resolve before reading

- **WHEN** a 4-sample named target feeds two readers, including a depth effect, on a device with limited resolve support
- **THEN** the report gives the selected sample count and depth route, resolves multisampled color once before its first sample and preserves the fixed dimensions, clear alpha and update cadence

### Requirement: High-precision shading derivatives and premultiplied debanding parity

Shading-normal derivative variance filtering and display-transfer debanding SHALL execute in `highp` (`f32` in WGSL) on both WebGL2 and WebGPU, avoid `NaN` or `Inf` at grazing silhouettes and zero-alpha pixels, and enforce `rgb <= alpha` after dithering on translucent spatial targets. Managed `@spatial pbr` surface programs outputting `tangentNormal` SHALL participate in the same shading-normal specular anti-aliasing and horizon occlusion stages as built-in standard and physical materials.

#### Scenario: Managed PBR surface with procedural normal detail

- **WHEN** a `@spatial pbr` surface shader outputs high-frequency `tangentNormal` variation and low roughness on both WebGL2 and WebGPU, including mobile half-precision stress coordinates above 256 pixels
- **THEN** both backends produce finite pixels matching within declared tolerance, suppress sub-pixel specular flicker identically to built-in lit materials, and preserve premultiplied alpha bounds on transparent display targets

### Requirement: Reversed-Z-Aware Hi-Z Pyramid and Bounded Screen-Space Raymarching

Hi-Z depth pyramid downsampling, Hi-Z SSR traversal, and contact-shadow raymarching shaders MUST declare `precision highp float;` on WebGL2, apply the correct conservative reduction operator (`min` for standard-Z, `max` for reversed-Z), and bound loop iterations strictly to prevent GPU timeouts.

#### Scenario: Conservative Hi-Z reduction handles odd viewport dimensions without missing occluders

- **WHEN** a viewport has odd pixel width or height during Hi-Z mip generation
- **THEN** each mip downsample samples the extra border row/column (3x2, 2x3, or 3x3 conservative reduction) so thin distant geometry is never dropped from coarse Hi-Z cells

#### Scenario: Bounded traversal checks the actual surface

- **WHEN** a reflective pixel projects a ray across hierarchical cells
- **THEN** the shader visits at most 32 cells, uses the nearest-depth bound only to skip empty segments and validates each accepted hit at full resolution in view-space metres
- **AND** the traversal retains the native depth values and clip-space convention of the active camera on each backend
- **AND** intermediate levels preserve full single-precision depth even when the device supports only half-float HDR color targets

#### Scenario: Contact shadows and Hi-Z SSR operate identically under standard-Z and reversed-Z

- **WHEN** the same scene renders under WebGL2 standard-Z and WebGPU/WebGL2 reversed-Z
- **THEN** contact shadows and Hi-Z reflection hit masks match within sub-pixel tolerance with zero depth-inversion artifacts

### Requirement: High-Precision SMAA, Log-Luminance, Bokeh, and 3D LUT Shaders

SMAA 1x (3-pass LUT), FXAA 3.11, log-luminance histogram/downsample, CoC Bokeh, and 3D LUT shaders MUST execute coordinate math in `highp` across WebGL2 and WebGPU, preserving premultiplied alpha invariance (`0 <= rgb <= alpha`) and avoiding `NaN` on zero-luminance or zero-alpha pixels.

#### Scenario: Spatial AA preserves coverage at transparent silhouettes

- **WHEN** a half-transparent gray surface meets a clear background
- **THEN** both filters smooth the diagonal in premultiplied RGBA and preserve the interior and exterior colors when composited over black and white
- **AND** SMAA uses RG8 edge and RGBA8 weight targets with a single pair of immutable area and search tables per device

#### Scenario: Log-luminance reduction handles completely black frames safely

- **WHEN** auto-exposure evaluates an all-black frame (`luminance == 0`)
- **THEN** log-luminance clamps inputs with a positive epsilon before `log2` and clamps output exposure strictly within `[minEv, maxEv]` with zero `NaN` or `-Inf`

#### Scenario: 3D LUT lookup aligns texel centers across all cube sizes

- **WHEN** a `N x N x N` 3D LUT is sampled at RGB `(0, 0, 0)` and `(1, 1, 1)`
- **THEN** coordinates map through `rgb * ((N - 1.0) / N) + (0.5 / N)` so identity LUTs reproduce input colors within 8-bit quantization tolerance

### Requirement: Explicit-gradient spatial texture sampling

The spatial compiler SHALL lower `mapGrad(uv, ddx, ddy)` and `textureSampleGrad(tex, sampler, uv, ddx, ddy)` to GLSL `textureGrad` and WGSL `textureSampleGrad`, preserving explicit levels for `textureSampleLevel`. It SHALL validate `uMap/uMapSampler` and `uTexture/uTextureSampler` pairs, allow explicit samples in varying branches and loops, and require uniform flow for implicit map reads and derivatives.

#### Scenario: Branched multi-tap sampling across WebGL2 and WebGPU

- **WHEN** a managed `@spatial` surface shader computes `dFdx(uv)` and `dFdy(uv)` in uniform control flow and invokes `mapGrad` inside a conditional branch for wrapped or offset UVs
- **THEN** compilation succeeds for both GLSL 300 es and WGSL, WebGPU uniformity validation passes, wrapped tile seams produce no coarse-mip artifacts, and both backends match within declared pixel tolerances

#### Scenario: Explicit LOD preserved on uMap

- **WHEN** a managed shader calls `textureSampleLevel(uMap, uMapSampler, uv, lod)` with a nonzero mip level
- **THEN** both GLSL (`textureLod`) and WGSL (`textureSampleLevel`) sample the requested mip level instead of ignoring `lod`

#### Scenario: Capture offsets and varying control flow

- **WHEN** an opaque-color reader supplies an offset screen coordinate and explicit derivatives inside a varying branch
- **THEN** both backends sample the same top-left coordinate, and replacing precomputed gradients with derivative expressions inside the branch fails at the authored location

#### Scenario: Both values of a selection are evaluated

- **WHEN** a `select` combines implicit and explicit samples and a helper discards a fragment while evaluating the unselected level or gradient
- **THEN** WebGL2 and WebGPU both discard that fragment, accept a scalar Boolean or a matching Boolean vector mask, and preserve the scalar or vector value type

### Requirement: Optional detail sampling on managed spatial surfaces

The managed spatial compiler SHALL derive an independent detail read from reachable `detail(uv)` and `detailGrad(uv, dx, dy)` calls in the effect, its helpers and PBR channels. Both calls SHALL return straight linear RGBA. The compiler SHALL check high-precision two-component coordinates and gradients, require uniform control flow for implicit samples and allow precomputed gradients inside varying branches.

#### Scenario: A channel uses a second image

- **WHEN** a surface clamps a weight map and reads repeated detail with explicit gradients from a helper reached by a material channel
- **THEN** the generated GLSL and WGSL use distinct samplers, preserve both gradient vectors and report both texture reads

#### Scenario: Unused detail helper

- **WHEN** a shader only reaches its primary map and leaves the detail helper unused
- **THEN** it requires only the primary map and emits no detail binding

### Requirement: Rotation-invariant UV footprint and NPOT mip helpers

`uvFootprint(dx, dy, baseSize, maxAniso)` SHALL return the texel-space UV Jacobian singular values and estimated scale as `vec3<f32>(pMax, pMin, max(pMin, pMax / max(1, maxAniso)))`. It SHALL normalize gradients before squaring in high precision and return zero for a zero footprint. `mapSize(level: i32)` SHALL return the map region's exact integer mip dimensions as `vec2<f32>`.

#### Scenario: Grazing large-texture derivatives stay finite and rotation-invariant

- **WHEN** a 3075×2053 NPOT surface is viewed at an 8:1 grazing angle and rotated 45 degrees in yaw
- **THEN** computed singular values `pMax` and `pMin` agree between axis-aligned and 45-degree orientations, remain finite with zero `NaN` or `Inf`, and produce exact integer mip dimensions matching `max(1, base >> level)`

### Requirement: Comprehensive Hardware GPU Capability Probing

`GpuCaps` (`@takten/render`) and `gpuCaps()` (`packages/backends/render-pixi/src/gpuCaps.ts`) MUST probe and cache hardware limits and optional extensions once per device generation — including `maxTextureImageUnits`, `maxTextureSize`, `maxAnisotropy`, `parallelShaderCompile`, `timestampQuery`, `drawBuffersIndexed`, `multiDraw`, `reversedZ`, and `float32Filterable` — resetting cleanly on context loss.

#### Scenario: Capability flags drive feature degradation deterministically across backends

- **WHEN** `openSpatialGL` or `openSpatialGPU` initializes or recovers from device loss
- **THEN** `caps()` populates all extended capability fields accurately from the live GL/GPU device without re-querying GL parameters on hot per-frame paths

### Requirement: Non-Blocking Async Shader and Pipeline Warmup

The 3D renderer MUST expose an Effect-scoped async pipeline warmup API using `KHR_parallel_shader_compile` on WebGL2 and `createRenderPipelineAsync` (`compileAsync`) on WebGPU so declared scenes, materials, and post-process variants finish compiling before first presentation without stalling frames.

#### Scenario: Parallel shader compilation polls without forcing synchronous GL link stalls

- **WHEN** a project warms a declared scene/material set on a WebGL2 host supporting `KHR_parallel_shader_compile`
- **THEN** the warmup scheduler initiates link jobs without calling blocking `getProgramParameter(LINK_STATUS)` until `COMPLETION_STATUS_KHR` reports ready, yielding cleanly across frames and reporting compilation counts and duration

#### Scenario: Warmup cancellation releases scratch targets cleanly

- **WHEN** a caller interrupts or cancels an in-flight async warmup Effect before completion
- **THEN** the renderer stops scheduling further compilation batches and frees any temporary warmup resources without leaking targets or corrupting live views

### Requirement: Zero-Stall Hardware Per-Pass GPU Timestamp Profiling

When GPU timestamp queries are supported and diagnostics are enabled, the renderer MUST record hardware GPU execution time (in milliseconds) for every major 3D pass (`shadowAtlas`, `depthNormalPrepass`, `opaque`, `gtaoSsil`, `hizSsr`, `transparentWboit`, `particles`, `postProcess`) via multi-frame ring buffers without ever stalling the active frame.

#### Scenario: Disjoint WebGL2 timer frames are discarded instead of reporting bogus spikes

- **WHEN** a WebGL2 host reports `GPU_DISJOINT_EXT === true` during timestamp readout
- **THEN** the profiler discards the tainted frame sample cleanly, retains valid pool capacity, and avoids injecting corrupted millisecond outliers into telemetry

#### Scenario: Missing timestamp extension degrades cleanly to explicit unavailable status

- **WHEN** a device or mini-game runtime does not expose `EXT_disjoint_timer_query_webgl2` or WebGPU `timestamp-query`
- **THEN** the profiler records zero GL/GPU errors and reports `gpuTimings: undefined` explicitly alongside CPU submission metrics

### Requirement: Managed linear material layers

A managed spatial shader SHALL sample packed linear material layers with an integer layer selector and explicit UV gradients on WebGL2 and WebGPU. The renderer SHALL preserve the independent data channels, use a single sampled texture binding for the layers, filter each layer independently, and manage the resource for the lifetime of the source and device.

#### Scenario: Two ground materials meet at grazing angles

- **WHEN** adjacent fragments sample different material layers with repeating coordinates and the same projected gradients
- **THEN** each sees its own filtered texels and continuous wrap, including normal components at fractional coverage or zero in the fourth channel

#### Scenario: Layered material is replaced or reloaded

- **WHEN** a layered input is replaced, its device is restored, or the view is released
- **THEN** subsequent frames sample only the committed resource for the current device and unused copies are released

### Requirement: Spatial maps with independent sRGB and alpha channels

On WebGL2 and WebGPU a spatial shader SHALL sample a `*.srgba.png` through the existing map input with hardware sRGB filtering for RGB and an independent linear alpha channel. The renderer SHALL preserve the source bytes during import and upload, share one native texture and its mip chain across sampler views, and honour each binding's filtering, wrapping and UV transform.

#### Scenario: Low visibility does not change the material weights

- **WHEN** a shader samples pixels with the same RGB and different alpha values including zero alongside repeating detail and linear material layers
- **THEN** the RGB weights agree within texture precision and the separate alpha values remain available at the same coordinates

#### Scenario: A map is shared across views and restored

- **WHEN** a clamped and a repeating binding read the same map before and after device recovery
- **THEN** both read their own addressed texels with one copy on the active device, and releasing the last source releases the texture and its mip levels

### Requirement: Gradient-Preserving Hex-Tiling and Triplanar Normal Reorientation

Stochastic hex-tiling shaders MUST pass analytically rotated `dFdx(uv)` / `dFdy(uv)` into `textureGrad` / `textureSampleGrad`, rotate sampled tangent normals back into surface tangent space, and run in `precision highp float;` so tile boundaries never spark mipmap discontinuities or specular seams.

#### Scenario: Hex cell boundary produces zero mipmap seam lines at grazing angles

- **WHEN** a hex-tiled floor is viewed at an 80-degree grazing angle across hexagonal cell transitions
- **THEN** each of the 3 hex taps supplies its rotated screen-space UV Jacobian to `textureGrad` so all taps select identical mip levels with zero boundary sparkle

#### Scenario: Triplanar UDN/Whiteout normal blending preserves outward surface orientation

- **WHEN** triplanar normal maps are sampled along X, Y, and Z projection planes on negative-facing cliffs
- **THEN** sign-corrected Whiteout/UDN normal blending preserves right-handed world normals without flipping lighting on `-X`, `-Y`, or `-Z` faces

### Requirement: High-Precision POM Raymarch Bounds and Foliage Vertex Deformation

POM shaders MUST clamp tangent-space view ray slopes, bound loop iterations strictly per quality tier, and execute in `precision highp float;`; foliage wind and actor-bend vertex shaders MUST match identically across color, shadow-map, and GPU-pick passes.

#### Scenario: Grazing POM view ray stays bounded and finite

- **WHEN** a camera views a POM surface nearly edge-on (`dot(N, V) -> 0`)
- **THEN** parallax step count scales up smoothly within the tier maximum and `parallaxScale / max(V.z, minZ)` clamps safely with zero `Inf` or UV smearing

#### Scenario: Wind-swaying foliage shadows match rendered blades

- **WHEN** a `Foliage3D` instanced batch casts shadows while swaying in `WindField3D`
- **THEN** the shadow depth shader evaluates the exact same deterministic vertex wind and actor-bend displacement so blade shadows stay anchored to blade tips

### Requirement: Shared wind and coverage across spatial passes

WebGL2, browser WebGPU and native SHALL apply the same wind, local anchor, interaction field and distance response to the selected model material after placing each occurrence. The field SHALL track the displayed camera in world space and expire with its owner. A rigid level transition SHALL preserve complementary opaque and cutout coverage through depth, color, outline and shadow passes. Renderers with displayed picking SHALL use the same coverage and origin for the selected pixel.

#### Scenario: Restore and move between views

- **WHEN** a bender crosses a field texel boundary, the view pans, another camera renders, and a saved scene is restored
- **THEN** the wake remains at the world-space contact until it recovers, the other view samples its own region and the restored scene inherits no stale compression
- **AND** roots, rigid atlas samples and unaffected material slots remain fixed

#### Scenario: A masked plant is picked in a held image

- **WHEN** a view holds the old picture while the wind and geometric detail change in a live view
- **THEN** the held pick uses the displayed displacement, cutout and transition and the live view uses the new values

### Requirement: Standard-Z and Reversed-Z Oblique Clip Matrix Accuracy

The oblique near-plane clipping matrix builder for `PlanarReflection3D` MUST derive valid clip-space plane transformations for both WebGL2 standard-Z (`[-1, 1]`) and WebGPU/WebGL2 reversed-Z (`[1, 0]`) projections without inverting depth test order or clipping visible near-plane reflections.

#### Scenario: Reversed-Z planar reflection preserves crisp hardware clipping

- **WHEN** a `PlanarReflection3D` camera renders on a reversed-Z WebGPU or WebGL2 view
- **THEN** the oblique projection maps the reflection plane exactly to the near depth boundary (`z = 1.0` in reversed-Z) with finite non-singular matrix entries and zero depth-inversion glitches

### Requirement: High-Precision Water Optics, Caustics, and Ripple Simulation

Water fragment and ripple simulation shaders MUST declare `precision highp float;` on WebGL2, enforce CFL wave-equation stability bounds on ripple propagation, and guard refracted depth reconstruction against `NaN` on sky depth samples.

#### Scenario: Ripple wave-equation ping-pong never diverges or explodes numerically

- **WHEN** multiple `WaterDisturber3D` impulses overlap on a `Water3D` ripple target over 1000 frames
- **THEN** wave propagation enforces CFL stability clamping and damping so ripple heights remain strictly bounded and free of `NaN`/`Inf`

### Requirement: Conservative AABB Hi-Z Projection and Depth Comparison

Hi-Z occlusion culling compute shaders MUST project all 8 corners of each world-space AABB into clip space, pass any AABB intersecting the near plane conservatively, select the mip level where the screen footprint spans at most `2x2` texels, and compare the AABB's nearest depth against the conservative Hi-Z depth with precision margin.

#### Scenario: Object straddling the camera near plane is never falsely culled

- **WHEN** a large mesh's AABB intersects or encloses the camera near clipping plane
- **THEN** the culling kernel marks the object visible immediately without dividing by non-positive clip `w`

#### Scenario: Conservative mip selection handles both standard-Z and reversed-Z

- **WHEN** an AABB projects to a `12 x 10` pixel screen rectangle
- **THEN** the kernel samples the `4`-texel footprint at mip level `ceil(log2(max(12, 10))) - 1` using `max` comparison under standard-Z (`min` under reversed-Z) with conservative epsilon bias so partially visible objects are never falsely dropped

### Requirement: Stylized Ramp, Depth-Normal Ink, and Weather Modulation Shaders

Toon ramp evaluation, depth-normal edge detection, and weather wetness/snow shaders MUST execute in `precision highp float;` with identical linear-space lighting math across WebGL2 and WebGPU, guarding steep grazing normals against depth-edge false positives.

#### Scenario: Grazing floor surface does not turn solid black under depth-normal ink outlines

- **WHEN** a flat floor is viewed at an oblique angle with depth-normal stylized ink outlines enabled
- **THEN** grazing-angle depth threshold modulation prevents false depth-discontinuity lines across smooth floors while keeping object silhouettes crisp

### Requirement: Instanced Bone-Palette and VAT Vertex Skinning Across Backends

Instanced skinning and VAT vertex shaders MUST fetch per-instance joint matrices or baked vertex displacements using a per-instance row attribute (`tkSkinRow`) across WebGL2 and WebGPU, producing results matching non-instanced `SkinnedMesh` rendering in color, shadow depth, and pick passes.

#### Scenario: Instanced skinned mesh matches single-mesh pose and normals

- **WHEN** an animated `SkinnedMesh` renders through the instanced bone-palette shader on WebGL2 or WebGPU
- **THEN** vertex positions and transformed normals match individual `SkinnedMesh` evaluation within `1e-4` world units across color, shadow-map, and GPU-pick passes

#### Scenario: Instanced skinning honors mobile float texture capability limits

- **WHEN** a host supports `RGBA16F` but not `RGBA32F` vertex texture fetch
- **THEN** the bone-palette uploader selects a supported float/half-float texture format (or falls back deterministically to individual `SkinnedMesh` draws when vertex texture fetch is unsupported) without WebGL/WebGPU validation errors

### Requirement: Physical resource attribution per view

Render diagnostics SHALL relate each pass to its view, device generation, physical extent, contributing content, draws, instances, triangles, copies, resolves and estimated bytes. Optional lifetime tracing SHALL distinguish creation, retirement, release and loss, identify the owner and distinguish live readers from idle resources. Shared storage SHALL count once.

#### Scenario: A shared attachment churns

- **WHEN** two cameras and a UI group sample one allocation during a 600-frame capture and a temporary attachment is recreated each frame
- **THEN** the report attributes each submission to its view and pass, charges the shared bytes once and identifies the temporary allocation site and equal creation and release totals

#### Scenario: A reader survives the producing pass

- **WHEN** a controlled reader holds a retired texture across scene exit and releases it before the end of 50 open and close cycles
- **THEN** the trace identifies the outstanding reader until release and reconciles created, released, lost and surviving resources with the measured baseline

#### Scenario: A viewport changes size on every frame

- **WHEN** a high-density canvas or a single camera rectangle within a fixed canvas changes extent or pixel ratio while rendering full-screen effects
- **THEN** the compositor releases idle attachments from superseded sizes by the end of the resized frame, preserves active views, borrowed surfaces and pending warmup targets, and reports the same resident storage when diagnostics start late

#### Scenario: An extension leaves the resolved spatial image unchanged

- **WHEN** post-processing samples resolved spatial color and an extension records no work, a culled pass or a pass touching only the final output
- **THEN** the live graph samples the producer's image at its actual extent with no extra color attachment or resolve
- **AND** a live extension drawing into scene color receives a writable target at the output extent and configured sample count

#### Scenario: Only another camera needs the normal map

- **WHEN** cameras on a shared layer cover disjoint sprite groups and only one group has a visible normal map
- **THEN** each refreshed view submits its own visible sprites and only the view with a visible normal map allocates a normal pass
- **AND** holding that view adds no sprite submissions or normal pass to the other views

#### Scenario: A spatial output reuses a previous picture

- **WHEN** all visible spatial outputs reuse published pictures between scheduled refreshes
- **THEN** no new geometry is submitted and the renderer can release transient draw attachments while preserving the published images and their picking data
- **AND** a periodic view retains the detail requests of its still-visible models until its next refresh, invalidation or removal

### Requirement: Asynchronous graphics timing evidence

A GPU measurement SHALL identify the frame and generation that issued it. Unsupported, disjoint, interrupted or expired measurements SHALL expose the reason for missing evidence. Disabled diagnostics SHALL add no readback, timer queries or per-object allocation.

#### Scenario: Results arrive out of order

- **WHEN** a later frame's timer completes first, another interval is disjoint and a device reset invalidates a pending read
- **THEN** the completed time belongs to its issuing frame, unavailable samples have separate reasons and the next generation inherits no prior timing
- **AND** disabling collection leaves the same displayed pixels and stops diagnostic GPU work

#### Scenario: WebGPU render passes overlap

- **WHEN** a logical pass covers 0–5 ms and 6–8 ms across overlapping native render passes, and another covers 3–5 ms and 7–10 ms
- **THEN** their measured times are 7 ms and 5 ms, and the frame sample and summary both report 9 ms
- **AND** encoding order does not affect the result, each overlapping interval contributes once per measurement, and the 5–6 ms gap contributes nothing

### Requirement: Locate costly spatial submissions

On request, a captured view SHALL identify its largest submitted groups by draw count and uploaded bytes, with their originating content where known. A group shared by several instances SHALL report the submitted work once. GPU durations SHALL retain the scope at which they were measured.

#### Scenario: A shared model appears costly

- **WHEN** two cameras see different numbers of instances of one model, one batch falls back to individual draws and the second camera later reuses its prior output
- **THEN** the capture identifies the submitting view, relevant model or group, instance count, draw count, uploads and available fallback reason
- **AND** the held output contributes no new model submissions and a pass timer supplies no inferred per-instance times

### Requirement: Declared variant readiness on the active devices

A public scoped operation SHALL prepare a named set of model, material, particle and sound variants without displaying them. Completion SHALL require every selected dependency and executable path on the current devices. Evidence SHALL identify the set, variant, profile, revision, device generation and outcome. Cancellation, invalidation and failure SHALL be distinguishable from success.

#### Scenario: Prepare before any occurrence is visible

- **WHEN** a project requests an unseen model with two material variants, a shadow pass, a particle program and alternate sounds before the first spatial view exists
- **THEN** completed work identifies each prepared path on the actual outputs, pending work prevents readiness and preparation adds no visible frame, live entity, particle birth, audible voice or simulation step
- **AND** file availability, offline validation and an empty current view cannot certify the set

#### Scenario: Share and interrupt a preparation

- **WHEN** two scopes request overlapping variants, one cancels mid-link and a required pass of the other fails
- **THEN** cancellation detaches one consumer, the survivor receives the failing backend, set, variant and source or pass, neither reports complete readiness and a later valid request can reuse still-owned work

#### Scenario: Invalidate a completed set

- **WHEN** a required source changes, the selected pipeline configuration changes, a prepared allocation is reclaimed, a device is replaced or the owning scope closes
- **THEN** the affected evidence immediately reports its invalidation reason, delayed results cannot restore it and a fresh request qualifies the current versions while unrelated valid sets remain usable

### Requirement: First use of prepared spatial variants

The first normal use of a still-ready variant SHALL reuse its prepared resources with zero blocking shader compilation, program linking, pipeline creation, asset upload or sound decoding. Device evidence SHALL distinguish preparation, first use and repeated use, including stalls and unavailable measurements. A backend unable to establish readiness SHALL identify the missing guarantee.

#### Scenario: Reveal every declared path

- **WHEN** a cold run prepares the set and first uses each declared variant through ordinary rendering, shadow, picking, particle and sound operations
- **THEN** backend traces record zero first-use compile, link, pipeline creation, blocking resource transfer and decode events for the set, including after requalification on a replacement device
- **AND** first-use intervals appear in frame statistics with the selected profile and actual work, and a separate cold control detects deferred work

#### Scenario: Change one material permutation

- **WHEN** a renderer prepares a single-sample masked variant and a later draw requests an undeclared blend or sample count
- **THEN** the earlier evidence covers only the declared combination, the new path reports its missing preparation and a new request can qualify it independently

### Requirement: Coherent environment parameters and cost evidence

A spatial pass SHALL use one committed set of range, atmosphere, lighting and terrain inputs per view. Environment updates SHALL reuse the existing typed bindings. Diagnostics SHALL attribute tested and rejected chunks, selected levels, visible instances, shadow work, light limits and physical submissions to the originating view and pass.

#### Scenario: Update several environment fields together

- **WHEN** two cameras share a program and one updates 22 scalar inputs together 10,000 times after warmup, then repeats the final values
- **THEN** the selected camera observes each complete update, the other camera keeps its own values, the parameter writer allocates zero new arrays or objects during the measured updates and the idle commit uploads zero bytes

#### Scenario: Composite a transparent surface at the horizon

- **WHEN** a spatial program reads `horizonVisibility` in perspectives or orthographic views with different horizon intervals
- **THEN** the input SHALL be one before the interval, decline with inverse smoothstep of forward view depth and reach zero at the end
- **AND** a view without a range SHALL supply one, including after a bounded view used the same program
- **AND** the input alone SHALL require neither a scene texture nor an additional pass

#### Scenario: Reconcile optimized and uncapped draws

- **WHEN** the same recorded views run with interior culling and grouping enabled and then with those optimizations disabled at identical levels, resolution, lighting and coverage
- **THEN** color agrees within target quantization, depth coverage and contributing pick identities agree and recorded color and shadow draws, instances and triangles reconcile with device submissions
- **AND** the low profile adds no full-screen volume pass for horizon fog and unavailable counters carry a reason
