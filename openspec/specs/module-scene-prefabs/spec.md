# Scene & Prefab Authoring

## Purpose

Scenes and prefabs are versioned source documents that compile into ECS data. The editor, CLI and MCP share the same edit commands and validation.

`@takten/scene` owns documents and compilation, `@takten/commands` owns mutations, and `@takten/editor` owns the visual workflow.

- Hierarchy, multi-selection, transform handles, typed inspector fields and component presets.
- Nested prefab instances, overrides, apply, revert, extract and make local.
- Timeline scrubbing and key editing, tile painting, path handles, collider editing and particle previews.

## Requirements

### Requirement: Document validation and serialization

The system SHALL use stable document entity IDs and references and validate component fields, named layers, required relations and cycles with precise locations. Canonical serialization preserves stable key order and omits redundant defaults. Version changes require explicit migrations. Component registration supplies editor hints, schemas and presets, with explicit exclusions for system-owned data.

#### Scenario: Document validation and serialization

- **WHEN** a test will reparent and paste a subtree
- **THEN** Internal references point to the preserved or newly pasted entities as appropriate. Invalid reparenting reports the cycle and leaves the saved file unchanged.

### Requirement: Prefab identity and overrides

Presets create editable entities from component combinations. The system SHALL store prefab instances as references with explicit overrides and preserve identity, child order and remapped internal references when extracting or making an instance local. Preview an apply operation's effects across instances. The system SHALL report broken override paths with instance and prefab context.

#### Scenario: Prefab identity and overrides

- **WHEN** a test will edit and apply an instance field override
- **THEN** Other unoverridden instances see the change. Revert an override and make an instance local without changing its resolved values. Undo restores the original canonical bytes.

### Requirement: Atomic edit commands

The system SHALL use atomic commands for every document mutation. A gesture, brush stroke, batch edit or multi-file reference update has one undo entry. The system SHALL validate all resulting documents before committing. An unsuccessful batch preserves disk, view and history. The system SHALL track document versions and surface overlapping edits.

#### Scenario: Atomic edits and incremental compilation

- **WHEN** a test will drag one of 4,000 entities
- **THEN** Untouched handles retain identity and the final view agrees with a full recompile. Pick stacked entities in visible draw order.

### Requirement: Incremental scene compilation

The system SHALL compile incrementally for ordinary edits and retain untouched runtime handles. Playtest uses the same scene compiler and runtime configuration as a game build. Interact with visual handles through the same command path as inspector and automation edits.

#### Scenario: Atomic edits and incremental compilation

- **WHEN** a test will drag one of 4,000 entities
- **THEN** Untouched handles retain identity and the final view agrees with a full recompile. Pick stacked entities in visible draw order.

### Requirement: Timeline and viewport tools

During timeline scrub, preview pose without dispatching gameplay cues. Recording and editing keys, changing loop ranges and moving markers update the clip through an undoable command. The system SHALL use scene-relative positions for path, anchor and collider handles.

#### Scenario: Timeline and viewport tools

- **WHEN** a test will record one clip key, paint a tile stroke and drag one path or collider handle
- **THEN** Each action adds one history entry. Undo restores canonical bytes. Playtest verifies the cue step, changed collision and resulting path geometry.

### Requirement: Runtime prefab part identity

`spawnPrefab` SHALL return the root and a map of every resolved stable part ID in the receiving World to its own runtime entity ID. Generated types SHALL constrain those lookups to that World. A mixed prefab SHALL have a simulation root and expose displayed parts separately by source instance and stable part. A branch missing its required anchor SHALL fail before allocating IDs.

#### Scenario: Address nested and tag-only parts

- **GIVEN** a typed prefab with a nested prefab that has a tag-only part
- **WHEN** code spawns the prefab and flushes the World
- **THEN** the root and nested part IDs address the entities of that instance, including the tag-only part, and TypeScript rejects lookups of unknown stable IDs.

#### Scenario: Spawn two copies with visual children

- **WHEN** two instances of a nested prefab with a collider, a model and a visual light are spawned, one is destroyed and its slot is reused
- **THEN** each game map identifies only its own simulation parts, the remaining model and light resolve to their own source instance and a stale lookup cannot select the replacement
- **AND** a standalone presentation prefab still returns every part in its own World

### Requirement: Standalone scene and prefab instances

The scene runtime SHALL support despawning all live entities recorded in a scene or prefab instance from its originating World through the structural command queue. ECS relation deletion rules SHALL apply normally.

#### Scenario: Tear down an instance with independent roots

- **GIVEN** a presentation instance with two independent parts and an unrelated entity in each World
- **WHEN** game code despawns the instance and flushes its World
- **THEN** both parts are gone and the unrelated entities remain alive.

### Requirement: Standalone scene and prefab assets

The scene runtime SHALL prepare the asset dependencies of an explicit set of built scenes and prefabs without consulting or modifying the simulation scene library or changing either World. The effect MUST report failures from the asset service.

#### Scenario: Prepare an overlay and its runtime prefabs

- **GIVEN** a built presentation scene and a prefab with assets declared in component fields
- **WHEN** game code prepares that set before spawning either document
- **THEN** the assets and their dependencies are loaded, and neither document is entered as a simulation scene.

### Requirement: Explicit prefab scene membership

`spawnPrefab` SHALL allow callers to suppress the implicit `SceneMember` tag for every part of an instance. It SHALL otherwise use the existing scene membership policy and the compiled order of stable part IDs for allocation and blueprint commands. Caller ownership SHALL preserve explicitly declared dynamic source records independently of membership.

#### Scenario: Replace a game-owned spawn in a step system

- **GIVEN** a simulation with scene switching enabled, a prefab with data and tag components, and an equivalent sequence of queued ECS commands in a second identical simulation
- **WHEN** both systems construct the entities and the prefab system opts out of implicit scene membership
- **THEN** the worlds have the same allocated entity IDs, iteration order and state hash after the step.

#### Scenario: Spawn a bound instance with caller ownership

- **WHEN** a caller spawns a prefab with declared dynamic sources and another identical simulation queues the equivalent game components and declared source records manually
- **THEN** both produce the same IDs, iteration order and state hash without implicit scene membership, and the caller retains the instance across a scene switch

### Requirement: Presentation prefab timeline preview

The timeline editor SHALL sample the pose of a presentation prefab at the playhead and support editing named marker keys through undoable clip commands. Preview MUST NOT dispatch markers or gameplay cues.

#### Scenario: Scrub a presentation prefab

- **GIVEN** a prefab with named animated parts and a clip with a marker track
- **WHEN** the designer scrubs to a different playhead time
- **THEN** the parts show the sampled pose and the marker track remains editable without any cue being sent.

#### Scenario: Scrub a presentation-only component

- **GIVEN** a prefab with a presentation-only component and a clip that keys its field
- **WHEN** the designer opens the prefab and moves the playhead
- **THEN** the edit viewport shows the sampled value without running a simulation step.

### Requirement: Presentation sprite skin selection

The animation frame SHALL apply an authored skin set selected by game code or a clip key to the named sprite parts of a presentation entity.

#### Scenario: Switch a presentation sprite between looks

- **GIVEN** a presentation entity with a named sprite part and two loaded skin sets
- **WHEN** game code selects one set and a playing clip selects the other
- **THEN** the corresponding texture appears on the named part in each frame that applies a selection.

#### Scenario: Preview a keyed skin switch

- **GIVEN** a prefab with an authored skin set and a clip that selects another set
- **WHEN** the editor samples the clip after the switch
- **THEN** the selected set's texture is visible without running a simulation step.

### Requirement: Prepared prefab root spawning

The scene runtime SHALL provide a prepared spawner for a single transformless prefab entity with no authored references or relations. Preparation MUST validate the selected override layout. Each call SHALL reserve and return the root ID, capture the override values and queue the blueprint in normal deferred order. The spawner SHALL honor the scene membership option and reuse command payload storage in steady state.

#### Scenario: Reuse the same override values object across queued spawns

- **GIVEN** a prepared root spawner with a selected override field and an authored field that is left at its default
- **WHEN** game code changes the override between two spawns in the same step and flushes the World
- **THEN** each entity has the override value present when it was queued and retains the authored default
- **AND** add listeners see those final values in the same order as with incremental ECS adds.

#### Scenario: Reject a misspelled override during setup

- **GIVEN** a compiled prefab and an override record with an unknown component field
- **WHEN** game code prepares the spawner
- **THEN** the error identifies the prefab and field before any entity is reserved.

#### Scenario: Change the override layout after preparation

- **GIVEN** a prepared spawner in development
- **WHEN** game code replaces an override component object or selects another field before calling it
- **THEN** the call SHALL report the changed override layout before reserving any entity ID.

### Requirement: Positional fixed-array entries

Scene and prefab compilation SHALL interpret `slot-N` as a zero-based fixed-array slot and `pNx` or `pNy` as the X or Y slot of zero-based point N. Omitted slots SHALL use the declared element default. A list with ordinary item IDs SHALL keep its lexical item order. The compiler MUST report conflicting slots, positions beyond capacity, and mixtures of ordinary IDs and positional keys at the affected field.

#### Scenario: Save and build a line with omitted zero coordinates

- **GIVEN** a line whose document omits a default coordinate before a later point
- **WHEN** a designer edits and saves the document and the prefab is compiled
- **THEN** all written coordinates retain their slots and the omitted coordinate uses the element default.

#### Scenario: Edit a sparse point list

- **GIVEN** a line with a sparse list of positional coordinates
- **WHEN** a designer uses a viewport handle to move a point
- **THEN** the handle is at the authored point and the edit updates the selected point with other points in their existing slots.

### Requirement: Explicit scene ownership and persistent entities

Leaving a scene SHALL despawn only entities carrying `SceneScoped` (`SceneMember`) that are not protected by `Persistent` (`KeepOnSceneSwitch`) or a persistent `ChildOf` ancestor. The runtime MUST NOT use `Transform2D` as an implicit destruction heuristic; caller-owned entities without `SceneScoped` and `Persistent` entities MUST survive scene switches and re-entry.

#### Scenario: Preserve caller-owned and persistent entities across scene transitions

- **GIVEN** an active scene with `SceneScoped` entities (with and without `Transform2D`), a `Persistent` (`KeepOnSceneSwitch`) entity, a `{ ownership: "caller" }` prefab with `Transform2D`, and a caller-spawned `Transform2D` camera entity without `SceneScoped`
- **WHEN** the simulation switches to another scene and later re-enters the first scene
- **THEN** all `SceneScoped` entities of the leaving scene (including transformless scene entities) are despawned while the `Persistent` entity, caller-owned prefab, and caller-spawned `Transform2D` camera remain alive with their IDs intact.

### Requirement: Scene-scoped runtime resources, lifecycle scopes, and enter/leave hooks

Each active scene instance SHALL own a `SceneContext` with a deterministic cleanup stack, typed `defineSceneResource` storage, and a forked Effect `Scope.Closeable`. Leaving a scene, restoring across scene boundaries, or disposing the World MUST run `onSceneLeave` listeners and deterministically finalize the leaving scene's `SceneContext` in reverse registration order before entering or activating the next scene.

#### Scenario: Finalize scene resources and Effect scope on leave and re-enter

- **GIVEN** a scene with `defineSceneResource`, `onCleanup`, `observe`, and an Effect `Scope` finalizer
- **WHEN** the simulation leaves to another scene and later re-enters the first scene
- **THEN** `onSceneLeave` runs, all cleanups and resource disposers execute in LIFO order, the Effect `Scope` closes, and re-entering constructs a fresh `SceneContext` and `SceneResource` instance.

### Requirement: Recordable pause- and step-safe scene transitions

`requestSceneChange` SHALL queue external or presentation-initiated scene transitions without mutating the World while paused or mid-frame, return a `SceneTransitionHandle` with explicit status (`"pending" | "completed" | "superseded" | "failed" | "cancelled"`), and deliver the transition through `SceneInput` on the next simulation step so `ReplayRecorder` and `ReplayPlayer` reproduce the transition on the exact same step.

#### Scenario: Replay a UI-queued transition initiated while paused

- **GIVEN** a paused App with `scenesPlugin`, `ReplayRecorder` capturing `SceneInput`, and a transition queued via `requestSceneChange`
- **WHEN** the simulation stays paused for a frame, then resumes and advances steps
- **THEN** no entity changes occur while paused, the transition executes on the next step with `"completed"` status, and replaying the recording reproduces the transition and per-step state hashes without divergence.

### Requirement: Scene-declared UI overlay mounting contract

`.scene` documents SHALL support an optional `ui` map of keyed overlay declarations (`id`, optional `layer`, `order`, and JSON `props`) compiled in deterministic `(order, key)` order into `SceneData` and `CompiledScene`. When a `SceneUiHost` is plugged in via `SceneUiOverlayHost` or `registerSceneUiHost`, entering a scene MUST mount its declared overlays, and leaving or timeline-scrubbing across scenes MUST unmount and restore them via the scene lifecycle `Scope`.

#### Scenario: Mount, unmount, and scrub scene-declared UI overlays

- **GIVEN** two scenes declaring distinct `ui` overlays and a registered `SceneUiHost`
- **WHEN** the simulation enters scene A, switches to scene B, and restores a snapshot back in scene A
- **THEN** scene A's overlays mount on enter, unmount when leaving for scene B, and unmount scene B's overlays while remounting scene A's overlays on restore.

### Requirement: Nested prefab sub-entity branch selection and spawning

`prefabPart` SHALL extract a self-contained `CompiledPrefab` branch by resolved stable part ID and MUST reject missing IDs or references/relations targeting excluded entities. `spawnPrefabPart` SHALL spawn a named prefab part onto an existing parent or root with local overrides, inherit scene ownership from `parent` when explicit ownership options are omitted, and support clean replacement or despawn of the part.

#### Scenario: Spawn, override, replace, and switch-cleanup a nested prefab part

- **GIVEN** a compiled prefab with a nested prefab branch, an unrelated sibling branch with external links, a scene-owned parent entity, and a caller-owned parent entity
- **WHEN** code extracts or spawns the nested branch onto each parent with local overrides, replaces an attached part via `options.replace`, and then switches to another scene
- **THEN** the attached parts resolve overrides and parent-relative `GlobalTransform2D` without affecting the parent, replacement despawns only the previous part, the part under the scene-owned parent despawns on scene switch while the part under the caller-owned parent remains alive, and extracting a branch with an excluded-entity reference throws with file, source entity, field/relation, and excluded target context.

### Requirement: Entity Component timeline adapter for unified timelines

`@takten/scene/runtime` SHALL provide `createEntityTimelineAdapter` plugging into `@takten/animation`'s `UnifiedTimelinePlayer` to resolve scene and prefab entities by stable name or part ref, validate component and `enumField`/`shortString`/color fields, write ECS fields deterministically, and refresh `GlobalTransform2D` hierarchies on `endApply`.

#### Scenario: Entity timeline adapter resolves prefab parts, validates fields, and updates transforms on scrub and advance

- **GIVEN** a spawned scene or prefab instance with `Transform2D`, `GlobalTransform2D`, `color`, `enumField`, and `shortString` fields wired to `UnifiedTimelinePlayer` via `createEntityTimelineAdapter`
- **WHEN** the player scrubs via `seek(time, { scrub: true })` and advances via `advance(dt)`
- **THEN** entity component fields and `GlobalTransform2D` matrices update deterministically without triggering cue callbacks on scrub, and missing entities, missing components, unknown `enumField` symbols, or oversized `shortString` values fail explicitly with contextual errors.

### Requirement: Strongly-typed scene definitions and direct TSX screen binding

`defineScene` SHALL define typed scene modules with `id`, optional `layout`, direct `screen` component and `screenProps(ctx)`, and `onEnter(ctx)` / `onLeave(ctx)` hooks providing `world`, `scope`, `params`, `ctx.spawn` (`SceneScoped`), and `ctx.resource`. `SceneScreenHost` MUST mount `screen` on enter/restore and unmount via `SceneContext.scope`. Typed `requestSceneChange(target, sceneDef, params)` transitions MUST be recordable and replay/scrub-deterministic.

#### Scenario: Typed scene lifecycle hooks, direct screen mounting, scrub, and world dispose

- **GIVEN** two `defineScene` modules with typed `params`, direct TSX-style `screen` components, `screenProps`, `onEnter`/`onLeave`, `ctx.spawn`, `ctx.resource`, and `SceneContext.scope` finalizers registered alongside a `SceneScreenHost`
- **WHEN** the simulation enters scene A with typed params, transitions to scene B via `requestSceneChange` (while paused then single-stepping), re-enters scene A, scrubs snapshots across the boundary, and disposes the World
- **THEN** `ctx.spawn` entities are marked `SceneScoped` and despawned on leave, `screen` mounts on enter and remounts with restored `params` on scrub, `onLeave` runs on leave, re-entry, and dispose while `SceneContext.scope` finalizers execute deterministically on leave, re-entry, scrub, and dispose (scrub/restore reconciles `SceneContext.scope` and screens without firing gameplay `onLeave` side effects), and replaying the `SceneInput` recording reproduces the typed transition and per-step state hashes identically.

### Requirement: Explain a resolved field by stable identity

A field query SHALL identify the document, stable instance and nested part path, effective value, inherited value, contributing sources in precedence order and permitted edit targets. Each contribution SHALL identify its source field or component default. Reverting a local override SHALL reveal the next applicable value. Unresolvable links SHALL identify the broken path.

#### Scenario: Follow a nested override

- **GIVEN** a component default, a prefab, a variant and a scene instance each supply a value for the same part
- **WHEN** an author inspects the field, reverts the local override and inspects it again
- **THEN** the first query identifies all contributors and the variant as the inherited source, the second resolves the variant value, and the instance and part retain their identities.

#### Scenario: Remove a referenced part

- **WHEN** a proposed change removes a part used by a nested override or reference
- **THEN** preview locates the referring instance, missing part and affected field, and applying the invalid batch cannot leave a dangling reference.

### Requirement: Report actual consequences of a command batch

Preview SHALL distinguish canonical writes from changes to resolved instances and unchanged values protected by overrides. It SHALL compare the full batch's before and after states on the same revision, including additions, removals and changes of inheritance. Potential references alone SHALL NOT count as changed values.

#### Scenario: Tune eight lights through one prefab

- **GIVEN** two scenes share eight lamp instances with a default range of 520 and one local override of 600
- **WHEN** an author previews changing the prefab range to 560
- **THEN** the report identifies one written prefab, seven changed instance fields and one protected override retaining 600, with no mutation or history entry
- **AND** applying the preview yields the predicted values, and undo restores the previous canonical bytes.

#### Scenario: Change ownership without changing a value

- **WHEN** a batch makes a prefab occurrence local at the same values or changes a field twice back to its original value
- **THEN** preview reports the ownership change separately and counts zero effective field changes for unchanged final values.

### Requirement: Field ownership at every content boundary

Each registered field SHALL have an authored initial value, system-owned state or a derived value as its role. Only authored fields SHALL accept direct persistent values. System-owned and derived fields SHALL remain inspectable at runtime. A step-only debug permission SHALL grant no source write access. An owner-defined coupled edit SHALL recompute dependent fields from the validated input.

#### Scenario: Reject state writes through alternate paths

- **GIVEN** Lampwright registers `Lamp.lit` as system state
- **WHEN** an author supplies it via entity creation, component addition, field edit, preset, prefab override, paste, document replacement, direct file import or promotion
- **THEN** each attempt identifies the source, entity or preset, component, field and ownership rule, and a batch containing it changes neither content nor history.

#### Scenario: Distinguish a debug override from persistent data

- **WHEN** a paused attempt overrides an explicitly debug-writable state value and requests promotion alongside a valid position edit
- **THEN** only the sandbox accepts the override, the mixed promotion fails atomically, and a separate promotion of the position succeeds as one edit.

#### Scenario: Preserve legitimate coupled values

- **WHEN** a user changes a points list with a declared item count or tries to supply a contradictory count independently
- **THEN** the supported list operation produces the correct count and round-trips, while the contradictory input is rejected at the count field.

### Requirement: Explicit migration of stored runtime fields

Validation SHALL apply registered version migrations to old components and partial overrides before checking permissions and before omitting default values. It SHALL report any remaining forbidden assignment, including an explicit default. Inspection SHALL preserve original bytes until an authorized save. Compiling invalid data SHALL fail.

#### Scenario: Load an existing project with mixed versions

- **WHEN** an old scene contains a migrated initial setting and a prefab override still supplies a system-owned default without a valid migration
- **THEN** the scene's intended initial behavior survives, the prefab reports its field and required migration, and validation leaves both source files intact.

### Requirement: Distinct scene definitions and layout targets

A launch target SHALL identify either a registered scene definition by ID with validated serializable parameters or a layout by project-relative path. Definitions MAY omit the layout or share one. Entering by definition SHALL apply its layout once and run the matching lifecycle. An explicit layout target SHALL instantiate the layout and its declared overlays without selecting a definition by file association.

#### Scenario: Select between two modes on the same layout

- **GIVEN** Battle and Training share the room layout and declare different screens and entry effects
- **WHEN** a user asks to play from the layout without choosing among the advertised modes
- **THEN** the selector offers both definitions and layout-only play, and a noninteractive ambiguous request returns those choices without launching.
- **WHEN** the user selects Training
- **THEN** Training receives its parameters, its screen mounts, and the room entities and entry effects appear exactly once.

#### Scenario: Run without a layout or without a definition

- **WHEN** a code-only title scene launches and then transitions to an explicit room layout
- **THEN** the title runs its hooks without a placeholder file, its scope closes once on transition, and the room loads without invoking either associated mode.

#### Scenario: Restore across shared-layout modes

- **WHEN** a recorded transition changes Battle to Training on the same layout and playback seeks to either side
- **THEN** the intended definition, parameters, screen, overlays and scoped resources follow the restored state, persistent entities survive, and restore repeats no gameplay entry or leave effects.

### Requirement: Validate externally selected scene targets

The system SHALL reject missing or duplicate definition identities, ambiguous runtime identifiers, unavailable layouts and invalid parameters before activating a target. Diagnostics SHALL identify the requested target and offending declaration or parameter path. A failed selection SHALL preserve the active scene.

#### Scenario: Reject invalid parameters and registration

- **WHEN** two definitions claim the same identity, a referenced file is absent or a direct request supplies an invalid difficulty
- **THEN** the corresponding error identifies both registrations, the missing path or the difficulty field respectively, with no partial entry or disposal of the active scene.

### Requirement: Spatial document fidelity

Scene and prefab documents SHALL express local 3D transforms, cameras, drawables, surfaces, lights, environments and two-clip playback controls through the shared component schema. Asset paths, selector names, explicit overrides and part identities SHALL round-trip. Derived transforms, sampled joints, device objects and editing cameras SHALL stay outside authored data.

#### Scenario: Nested spatial prefab

- **WHEN** an author overrides the transform and clip of a nested model part, saves, reopens and reverts the override
- **THEN** the same part resolves throughout, the saved document contains only authored values and the inherited pose and clip return on revert

#### Scenario: Environment and clip dependencies

- **WHEN** an author overrides an environment image and the second clip in a blend, then renames the image and reopens the scene
- **THEN** the image reference follows the rename, both clip selectors and the weight resolve and removing a referenced selector produces a field-specific diagnostic

#### Scenario: Dimension conflict in a batch

- **WHEN** a command batch attaches a spatial child to a planar transform, gives an entity two transform kinds or supplies a zero quaternion
- **THEN** validation points to the file, entity and offending path and publishes no changes to the document, running scene or undo stack

### Requirement: Spatial spawn and refresh parity

Scene entry, prefab spawn with overrides, nested branch spawn and incremental edits SHALL initialize and refresh the same current and previous spatial poses as a clean load. A fast spawn path SHALL either satisfy the complete requested hierarchy or reject an ineligible blueprint before allocating entities.

#### Scenario: Spawn with an existing spatial parent

- **WHEN** a nested prefab is spawned below a moved parent with a root override
- **THEN** all affected parts have the correct world pose on the first read and first draw, with stable part references and scene ownership

#### Scenario: Reparent, edit and exit

- **WHEN** an author reparents a model with `keepGlobal`, changes the new parent's scale and exits the scene
- **THEN** the initial reparent preserves its world pose, the subsequent subtree matches a clean compile and exit releases scene-owned instances while persistent entities retain valid resources

### Requirement: Spatial timeline application

The entity timeline adapter SHALL resolve spatial fields by the existing scene and prefab identities, apply a complete rotation as one normalized value, and refresh affected transforms and model samples after the complete batch. Scrubbing SHALL be silent.

#### Scenario: Rotating parent and animated child

- **WHEN** a timeline rotates a parent and selects a clip time on its nested child in the same evaluation
- **THEN** advancing and scrubbing to that time show the same composed pose, the scrub fires no cue and a bad selector identifies the track and part

### Requirement: Spatial physics documents

Scenes and prefabs SHALL preserve authored rigid bodies, collider shapes, named layers and geometry, joint relations, initial velocities and character settings through the shared component registry. Generated solver data, current contacts, controller results and transient movement requests SHALL stay outside authored documents.

#### Scenario: A reusable mechanical assembly

- **WHEN** a prefab with a fixed frame, hinged door, offset sensor and material override is saved, loaded, instantiated twice and refreshed
- **THEN** each hinge connects only its own parts, each override resolves to its intended child, and the two assemblies behave like equivalent entities created in code

#### Scenario: Edit and undo

- **WHEN** a designer changes the layer mask and collider dimensions of one occurrence and undoes the command
- **THEN** canonical document bytes and the next simulation from that document match the original and the other occurrence retains its own values

#### Scenario: Geometry catalog agreement

- **WHEN** authoring and game configuration declare identical named shapes in different orders
- **THEN** the editor, build and runtime agree on names, indices, dimensions and the geometry fingerprint
- **AND** changing a vertex or scale under the same name in only one entry rejects the affected target before publication with the shape and source identified

### Requirement: Valid spatial physics ownership

A collider SHALL resolve to its nearest body on itself or its spatial ancestor chain. Dynamic and kinematic bodies SHALL be spatial roots. Fixed bodies can have rigid, body-free ancestors. Physics chains SHALL use unit scale and explicit shape dimensions. Visual-only descendants can use arbitrary supported visual transforms.

#### Scenario: A scaled model on a capsule

- **WHEN** a character's model child is non-uniformly scaled while its capsule and body have unit scale
- **THEN** the change affects the displayed model only and the character's collision shape retains its authored dimensions

#### Scenario: Invalid branch

- **WHEN** a batch introduces a nested body, orphaned collider, scaled physics ancestor, cyclic reference or a joint with missing or identical endpoints
- **THEN** validation identifies the file, occurrence, component, field or relation and rejects the batch before changing any document or live assembly

### Requirement: Physical input validation

Authoring, build checks and runtime creation SHALL apply the same physical constraints to dimensions, quaternions, materials, masses, joint axes and limits, character settings and geometry references. Invalid geometry SHALL report the offending shape, sample, vertex or triangle. Heightfields and triangle surfaces SHALL belong to fixed bodies.

#### Scenario: Invalid collider variants

- **WHEN** a prefab selects an unknown convex hull, contains a zero-radius capsule or assigns a triangle surface to a dynamic body
- **THEN** each affected tool reports the offending field at its resolved source and simulation cannot begin with a substituted shape

#### Scenario: Malformed geometry

- **WHEN** a geometry definition contains a non-finite vertex, out-of-range triangle index, zero-area face, a hull with no volume or a heightfield with an incorrect sample count
- **THEN** the geometry is rejected before use with its name and the location or degeneracy that prevented construction

### Requirement: Reviewed collision placement

Accepting a collision plan SHALL create or update ordinary named collider children in one undoable edit. Refresh SHALL preserve unaffected entity identities, authored properties, unrelated siblings and instance overrides. A conflicting modification or removal with surviving references SHALL require explicit resolution. Repeating an identical acceptance SHALL produce zero changes.

#### Scenario: Refresh a shared crate

- **WHEN** two instances use the same baked parts, one overrides friction and the source changes the extent of one part
- **THEN** the preview identifies both affected occurrences, the override and existing identities survive acceptance and one undo restores the original geometry and placements

#### Scenario: Remove a referenced part

- **WHEN** a candidate would delete a manually adjusted child or strand a prefab override
- **THEN** the preview names the affected child and reference, and applying the unresolved plan leaves the document and history intact

#### Scenario: Apply twice

- **WHEN** the same accepted parts are planned again against the resulting revision
- **THEN** the second plan is empty and acceptance adds neither children nor an undo record

### Requirement: Explicit dynamic prefab sources

Only a simulation prefab's explicit `dynamicBinding` declaration SHALL select dynamic source parts. The declaration SHALL name unique spatial game parts by stable ID. Every dynamic spawn SHALL record exactly the declared parts in its selected branch, independent of ownership, graphics availability and visual content. Static placements SHALL use their existing scene origins.

#### Scenario: Spawn a nested branch with art removed

- **WHEN** a game spawns a branch containing one of two declared sources with the same appearance in rendered, art-stripped and headless builds
- **THEN** each records only that source with the same prefab, original part index, full instance root ID and appearance key, and a restored rendered game binds the correct branch

#### Scenario: Reject an invalid binding before spawn

- **WHEN** a declaration is empty, repeats a part or names a missing, visual-only or transformless part, or a dynamic spawn requests an undeclared anchor or appearance
- **THEN** validation identifies the prefab and offending path before allocation and the previous scene and next entity ID remain intact

#### Scenario: Spawn an ordinary prefab beside a bound prefab

- **WHEN** a game with source storage spawns an undeclared caller-owned prefab and a transformless prepared caller-owned root with reused overrides
- **THEN** neither writes a source record and IDs, listener order, iteration, snapshot bytes and state hash match the original equivalent incremental commands

### Requirement: One resolved hierarchy for both Worlds

A scene or prefab SHALL support game parts, purely visual parts and presentation components on a game part. Defaults, base prefab, variants, instance and part overrides SHALL resolve in that order. The two plans SHALL use independent stable order, references, asset handles and revisions. Ordinary entity fields and relations SHALL target the same World.

#### Scenario: Validate a nested branch before entry

- **WHEN** an author selects a branch with an excluded anchor, places a game child under a visual parent, creates a link cycle or writes a cross-World entity field
- **THEN** the error identifies file, instance, domain, part and offending path before allocation, and the previous scene, leases and pending history stay usable

#### Scenario: Override a shared component in one domain

- **WHEN** variants and an instance override the same visual field on a part with components registered in both Worlds
- **THEN** the closest valid override wins in that domain and an incremental refresh agrees with a cold compile
- **AND** a duplicate write at one level, a second transform on the mixed root or an authored runtime field fails at its own path

### Requirement: Recoverable presentation bindings

Scene entry, recorded transitions and opted-in dynamic spawns through ordinary, nested and scene-context entry points SHALL reconcile displayed parts from live committed source identities. Bindings SHALL respect scene, caller and persistent ownership through branch replacement, exit, re-entry and restore. Stale loads SHALL release their resources without publishing.

#### Scenario: Leave and restore across visits

- **WHEN** a scene-owned instance, a caller-owned instance and a protected descendant exist at a recorded switch and the game later restores the prior visit
- **THEN** the switch removes only the departing scene's unprotected parts, surviving parts keep valid assets and restore reconstructs exactly one current display per live source before drawing
- **AND** a late texture from the abandoned visit cannot overwrite any restored part

#### Scenario: Replace a pending appearance

- **WHEN** an instance changes branch while a selected appearance loads, the old load completes and the new asset fails
- **THEN** the obsolete version retires, the failure identifies the current part and asset, and a subsequent valid binding starts at the current pose with no replay of earlier effects

### Requirement: Initial scene presentation for spatial warmup

The rendered spatial player SHALL reconcile available start scene visuals and their world transforms after loading the initial files and before preparing the renderer. The first frame SHALL reuse each surviving display and its asset ownership. The operation SHALL leave the simulation, input, game event delivery and frame callbacks idle. A headless start SHALL skip visual preparation.

#### Scenario: Prepare a mixed scene at step zero

- **WHEN** a start scene has a spatial anchor, a visual child and a presentation camera
- **THEN** renderer preparation sees their initial world poses and loaded assets before any frame
- **AND** the first frame observes the same visual identities with no repeated publication

#### Scenario: Cancel before the first frame

- **WHEN** renderer preparation fails or is interrupted after the initial displays have been published
- **THEN** startup releases the displays and their assets through the owning App scope, without advancing the game

#### Scenario: Bind an authored surface during first-frame pose input

- **WHEN** automatic startup preparation encounters a visible surface whose declared shader has no committed inputs yet
- **THEN** it defers that drawable and prepares the rest of the scene, including validation of committed shaders
- **AND** a writer committed at first-frame pose input supplies the actual material for the first draw

#### Scenario: Require inputs outside automatic startup

- **WHEN** an explicit preparation or a draw encounters a visible programmable surface with missing inputs, even before a completed frame or after device replacement
- **THEN** the operation reports the entity and missing committed inputs

#### Scenario: Configure the initial view from published scene parts

- **WHEN** the start scene registers synchronous presentation setup during entry
- **THEN** it can resolve all available parts of that visit once after publication and before propagation of presentation transforms
- **AND** spatial preparation sees the configured camera, material inputs and visibility ranges at the current simulation tick
- **AND** registration closes before this setup runs, so a later registration cannot run on a second preparation of the same visit
- **AND** frame processing, explicit renderer preparation and device recovery do not run the setup again
- **AND** setup failure aborts the launch and releases the scene through its normal scope

### Requirement: Capacity rejection before standalone scene allocation

When a compiled scene needs more entity slots or declared sparse rows than its World has available, `spawnScene` SHALL reject the whole instance before allocating the first entity. A successful spawn SHALL retain stable part order, ownership and references.

#### Scenario: Insufficient entity slots

- **GIVEN** a caller-owned two-part instance in a three-slot World
- **WHEN** the caller tries to spawn another copy
- **THEN** the operation throws `CAPACITY_EXCEEDED`, both existing parts keep their IDs and state, the snapshot bytes and restore count are unchanged and the next spawn receives the same ID as in a World that skipped the attempt

#### Scenario: Sparse rows run out before slots

- **WHEN** the World has enough entity slots for a scene but too few rows for a component shared by several parts
- **THEN** the operation identifies the component and fires no add listeners
- **AND** after the caller frees enough rows the complete scene spawns in stable order

### Requirement: Map object bindings to scene instances

Authors SHALL bind source object kinds to prefab variants, typed component initial values, trigger regions, spawn points and cross-region references. Compilation SHALL resolve stable identities before linking and reject ambiguous, invalid or system-owned destinations.

#### Scenario: Connect a key and a gate

- **WHEN** a Tiled chest names a switch in another region or an LDtk spawn points to a destination entity and source order changes
- **THEN** each instance keeps its authored identity, converted units, local overrides and one valid link after reload

#### Scenario: Review a broken reference

- **WHEN** a referenced object disappears or a property targets a derived field
- **THEN** the preview names the object, property, prefab field and affected links and keeps the previous playable scene intact

### Requirement: Curve-authored ground and banks

One editable curve SHALL control the edge strip, continuous texture distance, joins, caps, fill and selected physical and navigation profiles of a 2D surface. Edits SHALL preview all affected outputs together and publish as one revision.

#### Scenario: Reshape a hill and riverbank

- **WHEN** an artist inserts a point, drags a tangent, changes a road width and closes a bank
- **THEN** the editor displays the new edges, fill, collision and walkable limits with stable texture phase at untouched anchors and undo restores all outputs

#### Scenario: Reject a broken outline

- **WHEN** the edit creates a zero-width segment, invalid crossing or failed decomposition
- **THEN** the tool locates the segment and keeps the previous playable geometry through save and reload

### Requirement: Simulation identities for persisted scene references

The scene runtime SHALL identify each distinct scene referenced by the active scene, transition targets captured in simulation state and live scene origins. The identity SHALL distinguish a definition from a direct layout and include its resolved simulation layout revision. Purely visual edits, UI declarations, preload order and unrelated scenes SHALL preserve that identity.

#### Scenario: Keep a part across a transition

- **WHEN** a persistent part from A survives entry into B and the World has a recorded request for C
- **THEN** the saved references cover A, B and C even when other subpackages were loaded first

#### Scenario: Change a layout under a stable definition

- **WHEN** the same registered mode changes a part ID, a simulation field, an entity reference or a parent in its resolved layout
- **THEN** the mode's simulation revision changes for a path, embedded data or compiled layout

#### Scenario: Replace an overlay or remove decorative geometry

- **WHEN** two Apps differ only in UI, presentation plans or the presence of a presentation World
- **THEN** equivalent simulation state produces identical saved scene identities without loading presentation assets

### Requirement: Review spatial collider placements together

Authors SHALL be able to preview and accept a set of spatial collision recipes against one project revision. The result SHALL account for their combined effect on the resolved documents, apply all accepted changes together and preserve the single-placement identity and override rules.

#### Scenario: Refresh two recipes in one prefab

- **WHEN** two recipes update distinct parts of a shared prefab and one occurrence overrides friction
- **THEN** preview shows the combined placement changes and affected occurrences, acceptance preserves the override and unrelated children, and one undo restores both recipes and the previous geometry
- **AND** reviewing the accepted state again proposes zero writes

#### Scenario: Two proposed writes conflict

- **WHEN** two recipes claim the same child or a proposed removal would break an override
- **THEN** review identifies the responsible recipes and affected location, and the unresolved set writes nothing

### Requirement: Spatial chunks from resolved presentation parts

An opted-in scene SHALL compile its resolved presentation parts into stable spatial chunks with conservative bounds and compatible instance groups. Each occurrence SHALL retain its own source part, transform, material choices and owner across chunk boundaries and level changes. Spatial indexing SHALL affect only the presentation revision.

#### Scenario: Rebuild a placement across a boundary

- **WHEN** two nested occurrences share a mesh, one straddles a chunk edge under a rotated, nonuniformly scaled parent and an author moves the other across that edge, edits its material and undoes both edits
- **THEN** incremental and clean builds agree on membership, bounds, groups and source references at each revision, unrelated chunk identities stay stable and the straddling occurrence draws once from either side

#### Scenario: Restore a moving occurrence

- **WHEN** an instance moves out of its authored bounds, teleports, is replaced in the same slot and the timeline returns to the earlier visit while a refinement is pending
- **THEN** each displayed sample uses the current full transform and live part, a stale completion cannot attach to the replacement and the restored scene has one display per surviving occurrence
- **AND** runs with delayed, fully resident and stripped presentation data agree on simulation IDs, snapshots and hashes for identical recorded inputs

### Requirement: Authored boundaries for interior visibility

Authors SHALL be able to identify interior volumes, exterior space, separating surfaces, contained parts and openings between spaces by stable references. Validation SHALL reject invalid topology and preserve the last accepted scene. Unproven enclosure or membership SHALL keep the affected content eligible for rendering.

#### Scenario: Edit a shared opening

- **WHEN** an author narrows an opening in one occurrence of a prefab, reopens the scene, reverts the override and then removes a referenced zone
- **THEN** only the addressed occurrence changes, revert recovers the inherited opening and the invalid removal identifies the file, occurrence, opening and missing zone without changing the accepted document or history

#### Scenario: Validate the enclosure

- **WHEN** an opening has zero area, connects a zone to itself or lies outside its declared boundary
- **THEN** validation locates the offending geometry or endpoint before publication
- **AND** a valid zone with uncertain boundary coverage keeps its contents eligible and reports the reason
