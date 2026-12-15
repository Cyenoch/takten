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

`spawnPrefab` SHALL return the root entity ID and a map from every resolved stable prefab part ID to the corresponding runtime entity ID. Generated prefab types SHALL constrain map lookups to the prefab's resolved part IDs.

#### Scenario: Address nested and tag-only parts

- **GIVEN** a typed prefab with a nested prefab that has a tag-only part
- **WHEN** code spawns the prefab and flushes the World
- **THEN** the root and nested part IDs address the entities of that instance, including the tag-only part, and TypeScript rejects lookups of unknown stable IDs.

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

`spawnPrefab` SHALL allow callers to suppress the implicit `SceneMember` tag for every part of an instance. It SHALL otherwise use the existing scene membership policy and the compiled order of stable part IDs for allocation and blueprint commands.

#### Scenario: Replace a game-owned spawn in a step system

- **GIVEN** a simulation with scene switching enabled, a prefab with data and tag components, and an equivalent sequence of queued ECS commands in a second identical simulation
- **WHEN** both systems construct the entities and the prefab system opts out of implicit scene membership
- **THEN** the worlds have the same allocated entity IDs, iteration order and state hash after the step.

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
