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

A non-looping particle effect without an emission rate SHALL end once its last burst has fired and none of its particles, trails or follow-up effects remain, even before its duration. Presentation bursts without an emitter or outline that share layer, z-index, blend mode and texture SHALL be submitted as one draw element that keeps each burst's position, tint and alpha.

#### Scenario: Sparks end with their particles

- **GIVEN** a non-looping effect with one burst at its start, short-lived particles, and the default duration
- **WHEN** its particles have expired
- **THEN** the effect has ended and no longer appears among the particle views, while an effect with a later burst still waits for it.

#### Scenario: Many bursts of one recipe

- **GIVEN** several bursts of one recipe with different positions and tints, and bursts of other textures or z-indices
- **WHEN** the frame is drawn
- **THEN** the bursts of the same recipe, layer and z-index share one mesh with each particle at its own position and colour, and the others are drawn apart.
