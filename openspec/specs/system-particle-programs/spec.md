# system-particle-programs Specification

## Purpose

Authors combine reusable behaviors into particle programs whose motion, events and costs can be inspected across presentation targets.

## Requirements

### Requirement: Composable particle behavior

Authors SHALL be able to define and reuse typed modules for system initialization and update, emitter initialization and update, particle spawn and update, event handling and renderer bindings. Within each stage, enabled modules SHALL run in authored order. A module SHALL declare its inputs, attribute reads and writes, units, coordinate space and supported execution targets.

#### Scenario: Change a behavior without changing the engine

- **WHEN** an author builds a radial force from vector math and a curve, uses it in two emitters, then disables it on one and changes its position relative to drag on the other
- **THEN** the first loses the force, the second matches the new order of operations and both retain their independent settings after reopening

#### Scenario: Attribute lifetime

- **WHEN** spawn initializes a custom temperature, update cools it and a sprite and light both read it after a neighboring particle dies
- **THEN** both outputs follow the surviving particle's value, a reused slot starts from the new spawn value and a read before initialization fails at the responsible module and input

### Requirement: Sample external data at a declared time

Modules SHALL bind typed, read-only sources for curves, textures, paths, transforms, posed geometry, collision queries and fields. A binding SHALL specify the quantity, space, sample time and access required by its stage. Preparation SHALL check availability on the selected profile. Inspection SHALL identify the actual source and revision used.

#### Scenario: Reproduce a moving source

- **WHEN** a texture controls births along a moving spline, a field steers the result and a second view opens after a source edit
- **THEN** both views use the same complete revision for the tick, zero-weight regions emit nothing and replay of the old trace uses its recorded data or identifies the missing input

#### Scenario: A query cannot run at the requested stage

- **WHEN** a compute stage requires a synchronous host collision query and the profile offers only a device-resident field
- **THEN** preparation identifies the module, source and access mismatch and an explicitly selected compatible CPU program can run the query

### Requirement: Emission and motion in the selected space

Programs SHALL support bursts, rate and distance emission, point, box, sphere, cone, spline and model sources, local and world motion, velocity inheritance, angular motion, forces, vector fields, drag, curl, attraction, orbit and positional constraints. Seeded sampling SHALL use stable identities independent of storage slots, view order and unrelated emitters.

#### Scenario: Move a source through a curve

- **WHEN** an emitter travels five units from zero carry at two births per unit over the same sampled path at different display rates
- **THEN** ten evenly spaced births occur along that path with the same per-birth samples, a stationary hold adds none and a declared teleport starts a fresh segment without bridging the jump

#### Scenario: Rotate and move an emitter

- **WHEN** identical local and world rings orbit a moving parent while a third emitter launches along a cone with inherited velocity
- **THEN** only the local ring follows later parent motion, the cone respects its half-angle and inherited velocity contributes once at birth

#### Scenario: Spatial forces and constraints

- **WHEN** particles starting on a sphere, inside a box and along a spline pass through a velocity field and a bounded vortex with gravity and a radial constraint
- **THEN** initial samples respect their authored bounds, the field changes velocity on all three axes, reversing circulation reverses the turn and the constraint keeps the declared radius within the fixture tolerance

### Requirement: Observable contact and event routing

Programs SHALL route typed birth, contact, death and external events to other emitters and instances through bounded channels. Producers SHALL identify the source, time and occurrence. Consumers SHALL see events once in a specified order. Collision queries SHALL be read-only. Event overflow, unsupported routes and missing historical inputs SHALL be reported explicitly.

#### Scenario: A fast particle strikes a thin surface

- **WHEN** a segment crosses a thin collider between two samples, bounces once, then expires
- **THEN** an impact child receives the first contact point, normal and incoming velocity, a later death child receives the final position and the collider receives no impulse

#### Scenario: Many producers and two consumers

- **WHEN** two instances send three ordered occurrences at one tick to a shared channel with room for two and two subscribed emitters
- **THEN** both receive the same first two occurrences on the next tick in the declared order, one overflow is attributed to the channel and a different scene receives nothing

#### Scenario: Bound a cascade

- **WHEN** a routing cycle could keep spawning descendants or the declared fan-out exceeds the target limits
- **THEN** preparation rejects the route with its source path and limiting count before any dependent emitter starts

### Requirement: Isolation of simulation and presentation

Gameplay particles SHALL retain their fixed-step storage, seeded randomness, physics and rollback contracts. Visual programs SHALL only consume approved read-only data. Changing render quality, skipping visual work, seeking a preview or losing a graphics device SHALL have no effect on gameplay events, inputs or restored state.

#### Scenario: Correct a predicted hit

- **WHEN** the same gameplay recording runs headless and with two cameras, reduced budgets and a correction across a hit
- **THEN** every simulation hash, gameplay particle and event agrees, each legitimate visual occurrence plays once and assigning a presentation-only module to gameplay fails during validation

### Requirement: Compute particle execution

A capable target SHALL support GPU-resident spawning, field sampling, update, compaction, view culling, sorting and drawing. Execution SHALL preserve declared limits, particle identity and ordering semantics. Ordinary playback SHALL require no synchronous device readback. A target SHALL expose the chosen path and the reason for any permitted alternative.

#### Scenario: Inspect a large particle field

- **WHEN** a compute-capable browser plays 65,536 live motes in a force field with two cameras viewing disjoint subsets and a subsequent partial group of 17 births
- **THEN** the field advances once per tick, all admitted indices stay in bounds, each view draws its own visible subset in the specified order and a capture shows compute and drawing consuming resident data

#### Scenario: Compare a portable program

- **WHEN** a seeded program with shared CPU and compute support is sampled at the same ticks and admission schedule
- **THEN** birth identities, counts and routing agree exactly, numerical attributes and images meet the declared tolerances and a route requiring unsupported synchronization is rejected before playback

### Requirement: Ordered simulation passes

Authors SHALL be able to schedule bounded passes over live particles or field cells, declare each input and output, and select a fixed iteration count. A pass SHALL read a completed input and publish its result to subsequent passes in the declared order. Inspection SHALL expose the executed passes, their work sizes and any rejected dependency.

#### Scenario: Iterate over a field before sampling

- **WHEN** a dye injection is followed by three neighbor-blur iterations and a particle stage that reads the field
- **THEN** the particles see the third complete result once per tick, the inspector accounts for all iterations and opening another view adds no update

#### Scenario: Reject an unsafe field pass

- **WHEN** a pass reads neighboring cells from its active write target, depends on a future output or requests more iterations than the profile permits
- **THEN** preparation reports the offending pass and resource or limit before allocating its field

### Requirement: Bounded fields and fluids

Authors SHALL be able to inject velocity, dye, heat and density into bounded two-dimensional grids, drive visible smoke, fire and liquid flow, and simulate three-dimensional smoke and fire in a volume. Programs SHALL expose field sampling to particles and materials. Resolution, steps, pressure iterations, volume samples and resident bytes SHALL be bounded and reported.

#### Scenario: A jet meets an obstacle

- **WHEN** an off-center jet drives dye and tracer particles toward a closed obstacle, then stops
- **THEN** dye and tracers advect around the obstacle, normal flow through its closed faces stays within the fixture tolerance, pressure projection reduces measured divergence and the field dissipates according to its settings

#### Scenario: Heat rises through a volume

- **WHEN** a hot source runs below cooler smoke, moves, stops and is reset
- **THEN** the rising plume responds to the source in three dimensions, the old plume decays, reset clears prior field data and a request exceeding the cell or memory limit fails before allocation

### Requirement: Layered planar outputs in a mixed scene

A composed effect SHALL preserve declared order relative to world and screen layers, share one simulation sample across views and expose exactly which planar outputs were reduced under pressure.

#### Scenario: Compare two overlapping impacts

- **WHEN** two hits overlap a moving 3D subject, planar sparks, a ribbon, a light and a distortion layer in opposing views
- **THEN** each view shows its intended occlusion and order, advancing the second view adds no particle step and budget reductions name the omitted output and cause

#### Scenario: Correct and replay an impact

- **WHEN** a late input removes one hit and the quality tier changes before the surviving effect finishes
- **THEN** the removed occurrence leaves no orphan light, trail or distortion and the surviving sample matches a clean replay at that tier

### Requirement: Soft Particle, Flipbook, and Translucent Smoke Binding Contracts

`@takten/graphics3d` 3D particle output bindings MUST expose validated optional fields for `softDepthRange`, `billboardMode`, `stretchScale`, `minLength`, flipbook grid animation (`flipbookCols`, `flipbookRows`, `flipbookFrame`, `flipbookBlend`, `flowMap`, `flowStrength`), and translucent wrap-lit smoke parameters.

#### Scenario: Invalid flipbook grid or soft-depth parameters fail explicitly at bind time

- **WHEN** a particle binding specifies `flipbookCols < 1`, `flipbookRows < 1`, negative `softDepthRange`, or non-finite `stretchScale`
- **THEN** binding validation fails explicitly with the emitter identifier and invalid parameter name

#### Scenario: Sheet dimensions are checked against the resolved texture

- **WHEN** a grid has a positive column or row count that does not evenly divide the corresponding texture dimension
- **THEN** preparing the visible output reports the emitter, the offending grid field and the resolved image size

#### Scenario: A local emitter reports world-space velocity

- **WHEN** a velocity-stretched binding samples a local emitter with a translated, rotated and scaled anchor
- **THEN** the displayed velocity includes the anchor's rotation and scale, excludes translation and preserves the local attribute

#### Scenario: Existing bindings omitting new options retain identical default appearance

- **WHEN** an existing particle recipe omits `softDepthRange`, `flipbookCols`, and `billboardMode`
- **THEN** particles render with crisp depth testing, full `[0, 1]` UV coordinates, and standard camera-facing orientation

### Requirement: Spatial emitter recipes

Authors SHALL be able to compile typed burst and rate recipes into ordinary spatial particle programs, bind them through a scene emitter or a cancellable burst, and reuse them in effect compositions. Seed, emitter and birth ordinal SHALL determine spawn samples. Output attributes SHALL have checked types, units and spaces. Playback SHALL isolate visual randomness and state from gameplay.

#### Scenario: Repeat a moving emitter

- **WHEN** a point burst, a cone burst and a spherical rate emitter run from identical seeds at different display cadences, first locally attached and then in world space
- **THEN** samples at equal program ticks match on the same execution profile, local particles follow the emitter, world births retain their motion and gameplay hashes agree

#### Scenario: Reject a bad recipe

- **WHEN** a cone half-angle exceeds pi, lifetime is reversed, drag is negative, curve keys repeat, opacity exceeds one or a beam or ribbon references a missing spatial vector
- **THEN** the diagnostic identifies the recipe and offending field before binding and directs unsupported attribute generation to the full program

#### Scenario: Pause or cancel an emitter

- **WHEN** scaled and real-time plays enter a simulation hold and the caller cancels one twice
- **THEN** only the real clock advances during the hold, cancelled output and future births stop and the play releases its reservation exactly once

### Requirement: Sampled spatial recipe contact

Program ticks SHALL apply gravity, drag and motion in declared units, resolve plane crossings or bounded read-only sweeps at impact time and expose ordered contact and death events. Replay SHALL use the required collision history, an explicit equivalent alternative or a located failure. Visual contacts SHALL have no authority over gameplay.

#### Scenario: Bounce before death

- **WHEN** a fast particle crosses a plane or swept solid within one tick and expires after the hit
- **THEN** the particle responds at the first crossing with the declared restitution and friction, contact precedes death and another view repeats neither event

#### Scenario: Query history unavailable

- **WHEN** a replay lacks the selected tick's collision sample or a profile cannot execute the declared query
- **THEN** the play uses its declared alternative with provenance or rejects the affected layer with the missing input and tick, without synthesizing contact

### Requirement: Prepare spatial particle outputs before playback

A declared particle variant SHALL prepare its selected program, attribute bindings and all requested output paths without creating a live play. Preparation SHALL preserve seeds, clocks, events, history and admission capacity. Evidence SHALL identify the selected execution profile and output revisions and expire when a dependency or execution device changes.

#### Scenario: Prime a shared program with several outputs

- **WHEN** a project prepares a dormant program with mesh and ribbon outputs, then starts it normally under two opposing cameras
- **THEN** preparation accounts for its resources without spending live slots or triggering motion, queries or cues, both output paths are ready at first use and the first admitted sample matches a clean run at the same seed and tick
- **AND** both cameras consume the single play's rows and admission costs under their normal view-local ordering

#### Scenario: Replace an output while preparing

- **WHEN** an output changes material while a program is being prepared and the obsolete work completes after the new binding
- **THEN** only the current program and material combination can supply readiness, the retired combination releases its resources and existing plays keep their valid clocks and samples
