# ECS Core & Determinism

## Purpose

`@takten/ecs` owns entity IDs, component and relation storage, queries, schedules and Single-Arena snapshots. `@takten/core` owns the app, plugin composition and fixed-step loop. `@takten/math` owns deterministic math and random streams. Transform and timer packages own their respective data and systems.

## Requirements

### Requirement: Entity lifetime and phase ordering

Entities are IDs, components are plain data, and systems hold behavior. The system SHALL define phase and dependency order explicitly, with deterministic ties and cycle diagnostics and express system gating and app or scene state transitions with explicit state. Scene changes remove scene-owned entities and preserve designated persistent entities.

#### Scenario: Entity lifetime and deterministic scheduling case 1

- **WHEN** a test will run the same composite recording with identical build inputs on Bun, Node, a browser and supported devices
- **THEN** Compare per-step state hashes. Introduce a controlled difference and verify the reported first divergent step and field.

#### Scenario: Entity lifetime and deterministic scheduling case 2

- **WHEN** a test will reverse registration order for dependent systems and confirm equal results
- **THEN** Introduce an ordering cycle or select an incompatible rollback backend and observe named startup errors. Simulate a long frame and confirm dropped steps and pause arbitration without a resume burst.

### Requirement: Deterministic step inputs and work

The system SHALL advance gameplay using fixed step counts, Arena-backed input and seeded randomness and ban wall-clock reads, unseeded random values and native transcendental math in simulation. The system SHALL use total ordering when iteration affects output and deterministic work budgets measured in operations. Surface non-finite writes with system, entity, component and field context.

#### Scenario: Entity lifetime and deterministic scheduling case 1

- **WHEN** a test will run the same composite recording with identical build inputs on Bun, Node, a browser and supported devices
- **THEN** Compare per-step state hashes. Introduce a controlled difference and verify the reported first divergent step and field.

#### Scenario: Entity lifetime and deterministic scheduling case 2

- **WHEN** a test will reverse registration order for dependent systems and confirm equal results
- **THEN** Introduce an ordering cycle or select an incompatible rollback backend and observe named startup errors. Simulate a long frame and confirm dropped steps and pause arbitration without a resume burst.

### Requirement: Rollback compatibility and restoration

The system SHALL store state required by rollback in the Arena or provide an exact backend snapshot or rebuild hook and reject configurations whose selected backend cannot support required rollback capabilities. Restore derived caches before any system observes restored state.

#### Scenario: Rollback compatibility and restoration

- **WHEN** a test will restore before a timer, teleport, scene exit or input correction
- **THEN** Replaying the suffix reproduces hashes and event order. Observe no camera sweep on teleport and no duplicate presentation events on correction.

### Requirement: Presentation isolation and time control

The system SHALL keep frame interpolation, local time, UI, locale, renderer, audio and haptics outside gameplay state and deduplicate presentation events by stable step and event identity across resimulation, including late-discovered events. The system SHALL arbitrate time requests so expiry of a temporary freeze cannot override an active pause. Clear accumulated background time on resume and report dropped steps.

#### Scenario: Presentation isolation and time control

- **WHEN** a test will reverse registration order for dependent systems and confirm equal results
- **THEN** Introduce an ordering cycle or select an incompatible rollback backend and observe named startup errors. Simulate a long frame and confirm dropped steps and pause arbitration without a resume burst.

#### Scenario: Headless and presented determinism parity

- **WHEN** the same seeded simulation runs successfully in headless mode and presented mode with identical inputs
- **THEN** Both runs produce identical state hashes at every step.

### Requirement: Transform propagation and timers

The system SHALL propagate hierarchical transforms after writes in dependency order and preserve world pose on supported reparent operations and reset interpolation for teleports and affected descendants. The system SHALL compute timer due steps without accumulated rounding drift and order simultaneous fires explicitly.

#### Scenario: Transform propagation and timers

- **WHEN** a test will restore before a timer, teleport, scene exit or input correction
- **THEN** Replaying the suffix reproduces hashes and event order. Observe no camera sweep on teleport and no duplicate presentation events on correction.

### Requirement: Scoped backend resources

Feature packages own contracts. Backends implement Effect services with declared capabilities. The system SHALL resolve host resources inside `buildApp` scopes.

#### Scenario: Backend startup failure releases acquired resources

- **WHEN** backend startup fails after acquiring one or more resources
- **THEN** Startup returns an explicit failure, releases each acquired resource exactly once in reverse acquisition order, and leaves no open handles from that startup.

### Requirement: Scoped backends and Effect boundaries

The system SHALL use Effect 4.2.0 for composition, boundary validation, I/O and lifetime management. Synchronous pure computation and per-step and per-frame hot paths MUST remain Effect-free. `Effect.run*` and `ManagedRuntime.make` MUST be restricted to game/tool entry points and test helpers. The system SHALL validate external data once at each owning boundary.

#### Scenario: Effect runtime entry points and hot paths

- **WHEN** verification checks an Effect call in a synchronous pure computation or hot path, or an `Effect.run*` or `ManagedRuntime.make` call outside the permitted entry points and test helpers
- **THEN** The offending call is reported as a boundary violation.

### Requirement: Cancellable timed presentation time requests

The system SHALL return an independent, idempotent release handle for every timed freeze and slow-motion request. Timed requests SHALL expire in real time and apply the slowest active scale subject to the shared freeze budget. Slow-motion recovery SHALL support a pure normalized easing function and default to linear recovery.

#### Scenario: Release an overlapping request

- **GIVEN** two overlapping freezes and two overlapping slow-motion requests
- **WHEN** the caller releases one freeze and the slower slow-motion request
- **THEN** the other freeze lasts until its deadline and the remaining slow-motion request then determines the scale.

#### Scenario: Curved recovery

- **GIVEN** a request that recovers from half speed over 200 ms with quadratic easing
- **WHEN** 100 ms of real recovery time has elapsed
- **THEN** the scale is 0.625 and reaches full speed after another 100 ms.

### Requirement: Blueprint allocation and component order

A successful blueprint spawn SHALL allocate its entity ID at the same point as `spawn` and add each component in blueprint entry order. It SHALL add extra components in override entry order after the blueprint components. An incremental construction at the same point with the same component insertion sequence and merged values SHALL produce the same entity IDs and packed component row order.

#### Scenario: Blueprint and incremental insertion from identical state

- **GIVEN** two Worlds with the same live entities and recycled slots
- **WHEN** one queues a blueprint and the other queues the equivalent spawn, component and tag commands
- **THEN** both allocate the same ID and have the same query iteration order and Arena state after flush.

### Requirement: Presentation animation playback

The animation runtime SHALL play clips and state machines in the presentation World on real or scaled frame time. Seeking SHALL sample the requested pose. An opted-in forward seek SHALL deliver crossed markers in order after posing. Default, backward, and simulation seeks MUST be silent. Playback SHALL invoke presentation callbacks in crossing order. Presentation animation MUST NOT dispatch simulation events or mutate the simulation World.

#### Scenario: Advance independent presentation clocks and seek

- **GIVEN** a player and a state machine on presentation entities with clips loaded and game time paused
- **WHEN** the app advances a frame and a game callback seeks one clip to a supplied time
- **THEN** the real-time animator advances and the scaled-time animator holds, and seeking shows the requested pose without firing crossed markers.

#### Scenario: Play over visual markers

- **GIVEN** a presentation clip with multiple named markers and simulation event keys
- **WHEN** frame advancement crosses the keys
- **THEN** the named markers reach presentation callbacks in order and no ECS events are sent by that playback.

#### Scenario: Seek forward with marker delivery enabled

- **GIVEN** a paused presentation player and an externally advanced playhead
- **WHEN** code seeks forward with marker delivery enabled and the App draws a frame
- **THEN** markers on the player and its sub-clips arrive in parent timeline order after posing, using the interval from the first seek's origin to the final seek's destination in that frame.
- **AND** zero-length and backward intervals deliver no markers, and seeking past a looping clip's end stops at its end without wrapping.

### Requirement: Presentation-only component registration

The App builder SHALL support registering component definitions only in the presentation World. The presentation schema SHALL expose those definitions for prefab loading and clip binding, including on a headless App. Presentation-only registrations MUST leave the simulation layout, snapshot bytes and state hash unchanged.

#### Scenario: Animate an authored visual component

- **GIVEN** a graphical App and a headless App with identical simulation configuration and a shared presentation-only component declaration
- **WHEN** both load a clip that targets that component and the graphical App samples it on a presentation entity
- **THEN** the visual World contains the sampled value and the two simulations produce identical snapshot bytes and state hashes.

### Requirement: Snapshot-safe symbolic and short-string component fields

The ECS schema SHALL provide `enumField` (closed string symbol table backed by compact integer indices) and `shortString` (bounded UTF-8 string stored inline as zero-padded Arena bytes) for components, binary resources, and fixed arrays. Both field types MUST reject out-of-set symbols or byte-length overflows explicitly and MUST produce bitwise-identical snapshots and state hashes across `snapshot()` and `restore()`.

#### Scenario: Round-trip symbolic and short-string fields through snapshots

- **GIVEN** a component with an `enumField` and a `shortString` field
- **WHEN** code sets values, captures a snapshot, overwrites the fields with other values, and restores the snapshot
- **THEN** the restored entity has the exact earlier strings and identical `stateHash()`, and invalid symbols or oversized UTF-8 strings throw before mutating Arena memory.

### Requirement: Typed component lifecycle hooks

`World.observe` and `AppBuilder` (`onAdd`, `onRemove`, `observe`) SHALL provide typed `onAdd` and `onRemove` component and tag lifecycle subscriptions. An `onAdd` callback MAY return a cleanup callback that MUST execute deterministically when the component is removed, the entity is destroyed, or the subscription is disposed.

#### Scenario: Component cleanup runs on removal and unsubscribe

- **GIVEN** an `observe` subscription whose `onAdd` returns a cleanup function
- **WHEN** the component is removed from one entity and the subscription is later unsubscribed while another entity still carries the component
- **THEN** the first entity's cleanup executes on removal after `onRemove` reads its data, and the second entity's cleanup executes on unsubscribe.

### Requirement: Presentation World

The system SHALL offer an App a second World, with the components and relations of the simulation World, for entities that only show the game. It SHALL NOT be part of snapshots, state hashes, recordings or restores, and its entities SHALL NOT change any id, snapshot byte or state hash of the simulation World. Render backends SHALL draw both Worlds in one sort order.

#### Scenario: Visuals leave the simulation untouched

- **WHEN** two equal simulations run the same steps and only one spawns, moves and destroys presentation entities between steps
- **THEN** the next gameplay entity id, the snapshot bytes and the state hash are equal in both after every step

#### Scenario: Visuals survive a restore

- **WHEN** the simulation World is restored to an earlier snapshot while a presentation entity exists whose id is also alive in the simulation World
- **THEN** the presentation entity keeps its handle and pose and is still drawn

### Requirement: Cameras and listeners of the presentation World

While the presentation World has a camera to show on the canvas, the system SHALL show its cameras there and not those of the simulation World; cameras that draw into a texture SHALL draw from either World. Post effects of a camera SHALL be read from its own World. While the presentation World has a listener, the system SHALL hear the game from the listeners there. A choice among cameras or listeners SHALL belong to the World it was made for and SHALL NOT be looked up in the other.

#### Scenario: Cameras that are visuals

- **WHEN** the presentation World gets two active cameras with a post effect on one and the simulation World is restored to an earlier snapshot
- **THEN** the views are those two cameras where the game last put them, the post effect is found for its view, and once neither is active the camera of the simulation World shows again

#### Scenario: A choice made among the cameras of the game

- **WHEN** one of two cameras of the simulation World was chosen to be shown and a camera of the presentation World with the id of the other becomes active
- **THEN** no error is raised, the presentation camera shows, and the chosen camera shows again once the presentation camera is inactive

### Requirement: AOT determinism parity and typed-array hot paths

Engine simulation steps (including `box2d.wasm`) SHALL produce bitwise-identical state hashes across Bun JIT and Bun AOT builds for the same seed and inputs. Core ECS and built-in simulation hot paths that suffer measurable accessor overhead under Bun AOT SHALL read and write Arena data through direct typed-array columns (`world.columns(...)`) rather than dynamic prototype-getter cursors or per-entity closure helpers.

#### Scenario: Identical state hashes across JIT and TS-to-AOT

- **WHEN** the same seeded gameplay recording runs under Bun JIT, Bun JS-to-AOT, and Bun TS-to-AOT (with and without `--trim`) for 10,800 steps including `box2d.wasm` physics
- **THEN** every checkpoint hash and the final `world.stateHash()` match bitwise across all runs.

#### Scenario: Transform hot paths use typed-array columns without changing hashes

- **WHEN** `transform.savePrevious` and `transform.propagate` execute across hierarchical and root entities under Bun AOT
- **THEN** matrix copies and local-to-world propagation write directly through typed-array columns, reduce AOT per-step time compared to cursor-getter loops, and produce identical state hashes and interpolation poses (including `Inherit2D` entities).

### Requirement: Deterministic spatial hierarchy

The simulation SHALL propagate local translation, unit quaternion rotation and scale through same-World 3D parents in dependency order, preserving the full affine result. Local and previous poses needed for replay SHALL be snapshot-safe or reconstructible on restore. Spatial math and ordering SHALL be deterministic across supported simulation hosts.

#### Scenario: Rotated descendants of a scaled parent

- **WHEN** identical inputs rotate a child beneath a non-uniformly scaled parent on two hosts and both replay from an intermediate snapshot
- **THEN** the transformed basis points match the composed parent and child matrices, including shear, and every corresponding step hash is identical

#### Scenario: Spatial changes between steps

- **WHEN** only one of two equal simulations has presentation-only spatial entities updated before and after presentation callbacks
- **THEN** the next drawn pose reflects the last presentation writes and both simulations have identical entity allocation, snapshot bytes and hashes

### Requirement: Spatial pose interpolation and discontinuities

Displayed transforms SHALL interpolate each local translation and scale linearly and rotations along the shortest unit-quaternion arc before hierarchy composition. First display, teleport and hierarchy discontinuities SHALL reset affected interpolation histories. Restoring a game step SHALL draw that step immediately and seed subsequent interpolation from restored state.

#### Scenario: Opposite quaternion signs

- **WHEN** two successive rotations encode the same orientation with opposite signs
- **THEN** intermediate frames keep the orientation and finite unit length, including on descendants

#### Scenario: Parent teleports and the player rewinds

- **WHEN** a parent teleports with a model and a camera beneath it, then playback returns to an earlier step
- **THEN** both descendants snap with the parent at each discontinuity, the next ordinary step interpolates from that pose and independent presentation entities keep their poses

### Requirement: Atomic spatial parenting

A spatial hierarchy SHALL reject cycles, mixed-dimensional transform chains, ambiguous dual transforms and cross-World parenting. Keeping world pose on reparent SHALL succeed only if the required local transform can be represented as translation, rotation and scale. Failure SHALL identify the affected entity and cause before publishing a mutation.

#### Scenario: Parent change requires shear

- **WHEN** preserving world pose requires an inverse of a singular parent or a sheared local matrix
- **THEN** the operation reports the reason and leaves the relation, pose, descendants and interpolation history intact

#### Scenario: Expressible parent change

- **WHEN** a rotated child moves between two uniformly scaled spatial parents with world preservation enabled
- **THEN** its world-space origin and basis vectors remain fixed through the next displayed frame

### Requirement: Composable spatial simulation

A simulation using 3D physics SHALL have one spatial transform history and propagation pass per fixed step, independent of graphics registration order. Presentation entities SHALL stay outside the solver. Presentation-only graphics SHALL allow simulation physics while keeping visual components outside the simulation layout.

#### Scenario: Shared transform ownership

- **WHEN** a game registers physics before or after its spatial graphics plugin, or registers only physics on a headless host
- **THEN** the simulation has one spatial pose history, a moving body advances once, and adding visual-only entities with matching numeric ids has no effect on physics

#### Scenario: A presentation model follows a simulation body

- **WHEN** a game displays an interpolated body through a separate presentation root, pauses, teleports it, restores and replaces its simulation scene
- **THEN** the visual follows the sampled pose once per frame, snaps at discontinuities and releases its association when the source lifetime ends
- **AND** parent relations stay within one World, an unrelated same-numbered visual keeps its own pose and full simulation hashes agree with the same simulation run headlessly

#### Scenario: Merged editor preview

- **WHEN** the editor previews a body and a locally parented model with the presentation definitions merged into its preview World
- **THEN** one local hierarchy propagates the body pose and the preview acquires no duplicate physics history

#### Scenario: Optional storage

- **WHEN** a game with only planar simulation or presentation-only graphics runs without 3D physics
- **THEN** its previous recording, World layout, entity allocation, saved snapshots and state hashes are preserved

### Requirement: Physics pose authority

Physics SHALL resolve this step's local poses and same-World parent relations after gameplay updates. Dynamic bodies SHALL own their simulated position and orientation from the first solve until removed or explicitly teleported. Kinematic targets SHALL drive ordinary movement. The final transform pass SHALL propagate solved poses to descendants, including interpolation discontinuities.

#### Scenario: Parent moves in the current update

- **WHEN** gameplay moves a rigid ancestor of a fixed collider during update and the collider's previous global pose differs
- **THEN** physics uses the new pose during that step and the final visible branch agrees with the committed collider

#### Scenario: Teleport and ordinary movement

- **WHEN** a dynamic body with a model child is explicitly teleported, then moves normally for a step
- **THEN** the body and child snap together on teleport, the requested velocity policy takes effect, and subsequent display samples interpolate from the new branch

#### Scenario: Competing writes

- **WHEN** a timeline or a direct transform write tries to drive an active dynamic body outside the teleport operation
- **THEN** the conflict identifies the body and affected pose field before another solve and directs the caller to a kinematic target or teleport

### Requirement: Physics restore identity

The simulation layout SHALL distinguish incompatible physics image formats, solver builds, capacities and collision geometry. World restore and rollback history SHALL let the owning runtime prepare an opaque resource from validated candidate bytes before replacing any live state. An accepted restore SHALL publish the new solver generation before any observer can query or step, including a restore to the same tick.

#### Scenario: Compatible checkpoint, different history

- **WHEN** an App restores a checkpoint with a different set of contacting colliders at the same tick via either restoration entry point
- **THEN** even a query in the first observer sees the restored identities and contact set without advancing simulation or rerunning component creation hooks

#### Scenario: Same-layout damaged image

- **WHEN** a direct snapshot or writable ring slot has valid layout, row counts and outer length but its solver payload fails validation or native decoding
- **THEN** restore rejects it before publishing, releases temporary owners, preserves the previous Arena, pending work, restore count, ring position and query results, and calls no restore observers
- **AND** the next valid step agrees with the original uninterrupted game

#### Scenario: Failure after replacement

- **WHEN** a restore observer fails after the new Arena and solver have been published
- **THEN** the advanced restore count identifies the replaced history, the session faults and cannot continue from stale physical results
- **AND** the caller can resume after a successful known-good recovery and must terminate the session if recovery also fails

#### Scenario: Incompatible checkpoint

- **WHEN** a game attempts to load a World captured with a different solver image version, geometry definition or image limit
- **THEN** the conflicting layout is rejected before replacing the live World and the existing game can continue from its original state

### Requirement: Simulation identity independent of presentation plans

Visual-only additions, edits or removal SHALL preserve simulation allocation order, asset handles, source records, compatibility fingerprint and deterministic history. Dynamic source identity and declared appearance selection SHALL be reconstructible from simulation state. A headless host SHALL validate the same plans without acquiring graphics resources.

#### Scenario: Remove a forest from one build

- **WHEN** a rendered game with visual trees, the same game without the trees and a headless run replay the same 900 steps including dynamic spawns
- **THEN** each step has identical simulation IDs, input bytes, snapshots and hashes, and captures distinguish the changed presentation revision

### Requirement: Optional dynamic source storage

The simulation SHALL reserve dynamic source storage exactly when its simulation prefab set contains an explicit dynamic binding declaration. The same declarations SHALL determine layout and compatibility in rendered, art-stripped and headless builds, including prefabs loaded later. Projects without declarations SHALL preserve their prior layout and history.

#### Scenario: Run without dynamic bindings

- **WHEN** an existing planar game, a presentation-only viewer or a spatial game without declared dynamic sources loads an existing recording and spawns ordinary prefabs
- **THEN** each keeps its original layout, entity allocation, saved snapshot bytes and step hashes with zero added simulation storage

#### Scenario: Delay the first bound prefab

- **WHEN** the only opted-in prefab arrives from a deferred package after the first checkpoint on one host and is already available on another
- **THEN** both hosts have the same simulation layout and fingerprint from startup and the same source records after identical committed spawns
- **AND** changing the declared source set invalidates incompatible checkpoints before replacement

### Requirement: One sampled spatial anchor per source

A displayed anchor SHALL consume its source's full interpolated world pose once. Only local visual descendants SHALL inherit that basis. The binding SHALL keep each World's hierarchy independent and rebuild the affected display on restore without changing independent presentation entities.

#### Scenario: Nested moving sources under nonuniform scale

- **WHEN** a rotated game child under a scaled game parent carries its own model and a visual light, then teleports, pauses and rewinds
- **THEN** the model basis matches the child's sampled affine basis including shear, the light offset applies once and the first restored frame snaps to the selected step
- **AND** a separate presentation entity with the same numeric ID retains its own pose

### Requirement: Integer step quotas in a managed App frame

A managed replication App SHALL use a single step owner to execute an explicit whole-step quota per frame. Elapsed frame time SHALL neither add nor remove scheduled steps. Each successful step SHALL expose a completed boundary before the next step. Quota execution SHALL respect lifecycle changes between steps and preserve the ordinary local and synchronized session clocks.

#### Scenario: Replay the same quota under different frame times

- **WHEN** two Apps receive identical seeds, inputs and quotas of zero, one, three and two steps with different frame durations and pause requests from local presentation
- **THEN** both report frame counts of zero, one, three and two steps, produce six equal simulation projections in order and run frame consumers once per frame

#### Scenario: Stop inside the quota

- **WHEN** the first of three scheduled steps reaches a terminal match condition or a later step fails before commit
- **THEN** the terminal step is the last published boundary in the first case, and only the successful prefix is published in the failure case
- **AND** a later wake cannot consume a stale quota

#### Scenario: Keep other step owners exclusive

- **WHEN** a synchronized rollback session waits for input and an ordinary local game resumes after a long pause
- **THEN** the session follows its own input and replay timing, the local game follows its configured accumulation limit and neither executes a managed quota

### Requirement: Spatial work follows actual changes

Static intent SHALL permit optimization while preserving the same current and interpolated affine poses as full propagation for all supported writes. Recomposition SHALL include changed descendants in parent-first order. Diagnostics SHALL distinguish tested, recomposed, inherited and reset work.

#### Scenario: Edit a tagged parent through a raw column

- **WHEN** a static parent's rotation changes by column write, a transform is added to and removed from an intermediate ancestor and a grandchild is reparented
- **THEN** all affected descendants agree with full propagation at each boundary, including shear and discontinuity resets, and unchanged static branches perform zero matrix recompositions

#### Scenario: Interpolate after movement stops

- **WHEN** a body moves, sleeps and wakes, a presentation callback edits a child after view preparation and playback restores during motion
- **THEN** the last edit reaches that draw, the previous pose advances even on the first stationary step and the first restored picture shows the exact restored state
- **AND** 30, 60 and 120 Hz displays agree at corresponding sample times without changing simulation hashes

### Requirement: Compact exact snapshots and tick-based history

A full snapshot SHALL remain independently restorable. Local history SHALL offer full and shared storage with exact reconstruction of the newest capture at a requested tick. The requested number of captures SHALL determine retention. Storage SHALL grow with the actual images and release abandoned captures. A failed capture SHALL preserve all valid history. Measurements SHALL include indices, staged versions and scratch.

#### Scenario: Replace, wrap and branch

- **WHEN** captures include duplicate ticks, changing lengths and partially filled final pages, wrap capacity, restore an older tick and continue along another branch
- **THEN** each retained tick reproduces its newest complete byte sequence, the abandoned future is unreachable before restore observers run and clearing history releases its references

#### Scenario: Read a retained image safely

- **WHEN** a caller edits the bytes returned from shared storage or requests a copy into an undersized destination
- **THEN** later reads still reproduce the exact snapshot and the short copy reports the required size before writing
- **AND** full storage retains writable slot views, and a missing tick returns absence in both modes

#### Scenario: Grow across a previous byte ceiling

- **WHEN** variable-length images grow while the requested tick window fills and wraps
- **THEN** each successful capture retains the whole requested window up to the available history, regardless of the aggregate byte count
- **AND** rewind releases discarded future storage in both modes and clear releases all image storage and scratch

### Requirement: Account for simulation storage by owner

Snapshot inspection SHALL reconcile fixed and table bytes with the complete image, including live rows, capacity and per-row cost. Sparse storage SHALL preserve component access, iteration order, entity generations and valid future allocation. Incompatible layouts SHALL fail before publication.

#### Scenario: Rare components churn

- **WHEN** a rare controller is added, removed and added to a recycled slot, the run restores, and an earlier layout is offered for import
- **THEN** only the current generation resolves, future allocation and events reproduce, the table cost follows occupied rows and the incompatible import identifies the version and regeneration required

### Requirement: Read-only blueprint capacity check

A World SHALL check the current capacity for one new entity per supplied blueprint and each declared sparse row. The check SHALL count retired slots, reserved entities and occupied rows against the World's registered limits. It SHALL report `CAPACITY_EXCEEDED` with the limiting resource and required and available counts before allocating IDs, changing storage or running lifecycle listeners.

#### Scenario: Retired slot and a reserved ID

- **WHEN** a World has one retired slot, one ID reserved by a queued spawn and one free slot, and code checks two blueprints
- **THEN** the check reports insufficient entity capacity, the pending command still applies on flush and the one free slot remains available

#### Scenario: Registered capacity differs from the authoring definition

- **WHEN** the same sparse component is registered with different limits in two Worlds and a batch would fill one store exactly and exceed the other
- **THEN** the check succeeds in the first World and names the sparse component in the second, with the same future allocation and query results as before either check

### Requirement: Committed seat commands on the fixed timeline

For each scheduled step the authority SHALL resolve at most one input per bound seat in stable seat and sequence order before gameplay. A frozen or inactive seat SHALL consume no sequence. Only a successful complete step SHALL publish its input acknowledgment, substitutions, contiguous remaining depth, events and projected state.

#### Scenario: Receive a batch with a hole

- **WHEN** a seat has sequences one, two and four queued and the host commits the tick assigned to one
- **THEN** only sequence one is acknowledged and remaining contiguous depth is one, including when several steps share a frame
- **AND** the next scheduled tick consumes two exactly once regardless of when packet acknowledgments arrive

#### Scenario: Freeze or fail during catch-up

- **WHEN** three steps are due and the first finishes the round or a late hook faults the first step
- **THEN** the finished round publishes only its final successful step, a failed step publishes no candidate output and neither case consumes later commands

### Requirement: Bounded missing input substitution

A missing command SHALL consume its scheduled slot with a recorded substitute. Only movement and facing may persist for up to two missing steps. Triggers, edges and new interactions SHALL clear immediately. A sustained gap or sustained depth of at least six for three steps SHALL invalidate the pending range and require a new baseline and start mapping.

#### Scenario: Stall while holding fire

- **WHEN** a moving player holds fire, misses three consecutive sequences and later delivers those commands
- **THEN** movement can persist for two steps, the third is neutral, no new shots occur, already committed actions continue and each substituted slot is identified by the acknowledgment mask or the invalidated range
- **AND** the late commands cannot execute after control resumes

#### Scenario: Reset an overfilled queue

- **WHEN** the depth after consumption is six for three consecutive committed steps
- **THEN** the old control generation retires, its outstanding actions receive a disposition and the next generation starts at sequence one after its own baseline is installed

### Requirement: Reproducible authoritative command history

An authoritative recording SHALL preserve the seed, compatibility identity, resolved per-step inputs, skipped reasons, control changes and selected adjudication samples. Offline verification SHALL reproduce the committed simulation projection and ordered outcomes from that evidence independently of transport timing, local display state and interest filtering.

#### Scenario: Repeat a match across presentation rates

- **WHEN** recorded control replacements, a substituted input and a fractional history decision are replayed without a socket at two presentation rates
- **THEN** ordered actions, committed projection hashes and final results agree at each covered tick while presentation emits each confirmed effect at most once

#### Scenario: Detect incompatible or incomplete evidence

- **WHEN** a verifier receives a different command layout, a missing decision or only one recipient's partial view
- **THEN** it identifies the compatibility field or missing boundary and cannot report a verified authoritative replay

### Requirement: Bounded local command reconciliation

An input-authoritative client SHALL reconcile from the latest validated local checkpoint at a safe boundary. It SHALL apply all newer state even with the same consumed input number and silently replay only the contiguous unconfirmed suffix for the current controller. Catch-up SHALL expose a complete corrected state or request a fresh baseline.

#### Scenario: Advance authority without consuming more input

- **WHEN** several snapshots arrive in one frame and the last two confirm the same sequence but the newer one reports damage or death
- **THEN** ordered updates and events survive, the latest local state wins, and at most one correction starts from that state before new input
- **AND** a substituted command covered by the checkpoint contributes no repeated action

#### Scenario: Cross replay limits

- **WHEN** a correction has 16, 17, 32 or 33 unconfirmed commands, a missing sequence or an obsolete control generation
- **THEN** up to 16 replay synchronously, 17 through 32 stage at most eight older steps per frame, and longer or incomplete current histories request a new baseline
- **AND** three consecutive frames that fail to close the gap trigger recovery, stale generations cannot publish and no partial result replaces the displayed state

#### Scenario: Retire catch-up time with its controller

- **WHEN** the steps due this frame would exceed 32 unconfirmed commands or a step hook requests a fresh control baseline
- **THEN** the frame reports only steps already executed, and the old control phase discards its remaining time
- **AND** the next controller can execute its first fixed step as soon as one step of time arrives

#### Scenario: Replay without side effects

- **WHEN** a suffix includes a buffered action, a held trigger and a delayed release
- **THEN** its local state matches a single run from the checkpoint, with no extra device polls, outgoing commands, world steps, persistent writes, audio, haptics or simulation events

### Requirement: Shared local spatial correction

Spatial correction SHALL affect a single displayed pose per local actor and frame. The simulation, aim rules and hit queries SHALL use uncorrected state. Small corrections SHALL decay with real display time and respect static obstruction. Discontinuities SHALL reset the affected visual history.

#### Scenario: Correct twice before a previous offset decays

- **WHEN** a moving player receives two position corrections 20 ms apart while the camera and an attachment track the same actor
- **THEN** the second starts from the current displayed position, every dependent samples the same corrected root once and the residual decays without altering the simulation hash

#### Scenario: Cross a wall or replace the actor

- **WHEN** a residual points through static cover, a correction exceeds 1.5 metres or the actor jumps discontinuously, dies, respawns or changes identity
- **THEN** an obstructed offset stops at cover and each discontinuity snaps the affected root, descendants and camera to the new pose without dragging an unrelated visual
