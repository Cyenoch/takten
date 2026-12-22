# Content Browser & Asset Pipeline

## Purpose

The content browser manages project files and references. The asset pipeline turns source media into target-specific artifacts and exposes them through typed runtime handles.

`@takten/editor` owns the content browser. `@takten/assets` owns runtime handles. The build, media and atlas packages own asset processing.

- Search, type filters, thumbnails, audio audition, import controls and asset usage inspection.
- Drag and drop from the file system and from the browser into a scene or inspector.
- Atlas packing, font subsetting, audio conversion, texture variants and subpackage loading.

## Requirements

### Requirement: Transactional content operations

The system SHALL store normalized project-relative asset identifiers and validate canonical paths and bounded uploads. Stage imports before command execution, and make rename, move, delete and reference updates transactional and undoable. The system SHALL report usages before destructive changes.

#### Scenario: Content operations and discovery case 1

- **WHEN** a test will import three images onto a scene
- **THEN** One undo and redo restores all affected files, references and entities. An out-of-root path, invalid staging identifier or oversized upload leaves the project unchanged.

#### Scenario: Content operations and discovery case 2

- **WHEN** a test will search and browse a collection of 1,000 images while interacting with the viewport
- **THEN** Change import settings and verify that the changed asset refreshes and existing references remain valid.

### Requirement: Content discovery and drop placement

The system SHALL virtualize large asset collections and generate previews on demand. Refresh affected previews and viewport assets after edits. Dragging an asset onto the viewport uses its registered preset and the drop position.

#### Scenario: Content operations and discovery case 1

- **WHEN** a test will import three images onto a scene
- **THEN** One undo and redo restores all affected files, references and entities. An out-of-root path, invalid staging identifier or oversized upload leaves the project unchanged.

#### Scenario: Content operations and discovery case 2

- **WHEN** a test will search and browse a collection of 1,000 images while interacting with the viewport
- **THEN** Change import settings and verify that the changed asset refreshes and existing references remain valid.

### Requirement: Asset lifetime and loading

The system SHALL keep asset interning, load state, retries, caching and release in `@takten/assets`. Simulation assets MUST be available before the relevant step begins. Presentation assets may load asynchronously with observable failure states. Concurrent requests share work and cannot publish stale results after an asset is replaced.

#### Scenario: Asset lifetime and loading

- **WHEN** a test will load an optional level containing an asset absent from the main package
- **THEN** Simulate a transient failure, display progress and retry, then confirm the replay agrees with a preloaded run.

### Requirement: Reproducible media builds

The system SHALL derive stable build outputs from the source, settings and pinned tool version and preserve sprite anchor, trim, flip and normal-map alignment in atlases. The system SHALL select supported compressed texture variants with a declared fallback and keep derived metadata and source identifiers consistent across editor and builds.

#### Scenario: Reproducible asset processing

- **WHEN** a test will build the same fixture twice with the same tools
- **THEN** Compare output bytes and metadata. Compare trimmed and original sprites for visual alignment and confirm texture fallback on a host without the compressed format.

### Requirement: Font and audio build diagnostics

Subset fonts against shipped strings while preserving fallback and reporting missing glyphs with locale and key. The system SHALL record audio duration and loudness, validate loops, and report asset and package byte totals.

#### Scenario: Reproducible asset processing

- **WHEN** a test will build the same fixture twice with the same tools
- **THEN** Compare output bytes and metadata. Compare trimmed and original sprites for visual alignment and confirm texture fallback on a host without the compressed format.

### Requirement: Disk-backed DataFiles testing helper

`@takten/platform/testing` SHALL provide `createDiskDataFilesPlatform(rootDir)` returning a `DataFiles`-compatible reader whose `fetchText(path)` resolves relative asset paths within `rootDir` and fails with a path-scoped `PlatformError` on missing files, empty paths, or directory traversal outside `rootDir`.

#### Scenario: Load data files from disk in headless tests

- **GIVEN** a directory containing `.particle.json` and referenced `.curve.json` files
- **WHEN** `particlesPlugin({ platform: createDiskDataFilesPlatform(rootDir) })` loads the effect and `fetchText` is called on a missing or escaping path
- **THEN** valid files load and parse into the particle registry
- **AND** missing or escaping paths fail with a `PlatformError` naming the asset path.

### Requirement: Inline component authoring metadata

`@takten/ecs` SHALL allow `defineComponent`, `defineTag`, and field constructors to attach optional frozen `authoring` metadata (`label`, `description`, `group`, `color`, `icon`, `hidden` on components and tags; `label`, `description`, `min`, `max`, `step`, `unit`, `color`, `hidden`, `group` on fields). The system SHALL validate numeric bounds (`min <= max`, finite `min`/`max`/`step`, `step > 0`) and field compatibility eagerly with zero impact on Arena layout, snapshot bytes, or state hashes.

#### Scenario: Validate and freeze inline authoring metadata without Arena impact

- **GIVEN** component and field definitions carrying valid or invalid inline `authoring` metadata
- **WHEN** `defineComponent` or `defineTag` executes and worlds are created and snapshotted
- **THEN** invalid bounds (`min > max`, `step <= 0`, non-finite numbers) or incompatible field hints fail eagerly with `INVALID_CONFIG`
- **AND** valid metadata is frozen and produces identical Arena byte lengths, snapshot bytes, and state hashes to unannotated equivalents.

### Requirement: Build-time component auto-discovery

`@takten/build` SHALL automatically discover exported `defineComponent` and `defineTag` declarations across project `src/**/*.{ts,tsx}` using AST parsing, generate document/schema types without requiring `src/authoring.ts`, coexist cleanly with legacy `src/authoring.ts` while rejecting conflicting distinct definitions, and track discovered component files in type freshness checks.

#### Scenario: Auto-discover multi-file inline components without src/authoring.ts

- **GIVEN** a project with no `src/authoring.ts` and multiple source modules under `src/` exporting `defineComponent` and `defineTag` definitions with inline `authoring` metadata
- **WHEN** `build.ensureTypes()` and scene compilation run
- **THEN** `.takten/documents.ts`, `.takten/prefabs.ts`, `.takten/scene.schema.json`, and `.takten/prefab.schema.json` are generated with the discovered components and inline field constraints
- **AND** editing a discovered component file or adding a new component file causes `detectStaleTypes` to report the changed component file as stale.

#### Scenario: Coexistence and conflict detection for discovered components

- **GIVEN** a project with `src/authoring.ts` registering an exported component alongside additional exported components in `src/`, or two distinct files exporting different `defineComponent` calls with the same component name
- **WHEN** `loadAuthoring` resolves the project registry
- **THEN** components shared identically with `src/authoring.ts` merge without duplicate errors
- **AND** genuinely conflicting definitions with the same component name fail explicitly with a `ProblemError` naming the component and conflicting source files.

### Requirement: Authoritative authoring sources and runtime state

TypeScript SHALL define components, systems, scene lifecycle and gameplay rules. TSX SHALL own screen structure. Structured documents SHALL own editable content. Each authored value SHALL have one source at each declared override level. Editor, CLI, MCP and authoring scripts SHALL submit structured edits through the same validated commands. Builds and previews SHALL derive initial ECS state from equivalent inputs.

#### Scenario: Change behavior and placement independently

- **WHEN** an author moves a prefab instance, a developer changes a movement rule and an agent adjusts a table entry
- **THEN** each edit changes only its owning sources and declared references, the compiled game reflects all three edits and equivalent seeded builds agree at the first simulation step.

#### Scenario: Resolve multiple contributors

- **WHEN** a prefab overrides a component default and a scene instance supplies a local override
- **THEN** the nearest explicit override wins, removing it reveals the inherited value and conflicting declarations at one level produce a located error.

#### Scenario: Inspect runtime state and regenerate content

- **WHEN** a system changes a live value and the developer stops play without promoting any experiment
- **THEN** rebuilding from the same sources reproduces the authored start, and regenerated outputs and cached World state cannot overwrite source files.

### Requirement: Identify the editable source for game content

Content discovery SHALL identify each item's kind, owning source and allowed editing route. It SHALL distinguish TypeScript behavior and TSX screens, scenes, prefab defaults and instance overrides, typed tables, module-owned assets, derived files and live simulation values. Derived outputs SHALL point to their inputs and regeneration action.

#### Scenario: Choose where to change a value

- **WHEN** a user inspects a prefab occurrence, a table-backed value, a TSX screen and a compiled document
- **THEN** the available actions lead to the local override or prefab source, the typed table, the TSX source and the source document respectively
- **AND** the derived file offers regeneration and the runtime view identifies values that require explicit promotion.

#### Scenario: A plugin owns a content format

- **WHEN** a plugin registers an editable asset with its own validation and commands
- **THEN** the Editor and agent identify the same owner and edit route, and an invalid edit reports the source asset and field without creating a second representation.

### Requirement: Deterministic field metadata composition

The registry SHALL combine inline and explicit metadata for the same definition per field and property. Missing properties SHALL preserve earlier declarations, equal constraints SHALL coalesce, and contradictory constraints or ownership SHALL fail with both sources. Explicit display hints SHALL take precedence for the same property and locale. Visibility SHALL be independent of field ownership.

#### Scenario: Enrich discovered metadata

- **GIVEN** a component declares a speed range of 1 through 50 inline
- **WHEN** explicit registration supplies only a unit of px/s and a localized title, in either discovery order
- **THEN** the effective field has the title, unit and both limits, and 51 is rejected by every authoring path.

#### Scenario: Resolve conflicts before generating schemas

- **WHEN** two sources declare different limits for the same bound, incompatible ownership, or a merged minimum above the maximum
- **THEN** loading fails with the component, field, conflicting values and source locations before replacing any catalog or generated type.

#### Scenario: Hide an editable value

- **WHEN** a project hides a field from ordinary display while allowing its initial value to be authored
- **THEN** the normal Inspector omits the field, a valid explicit edit round-trips, and changing visibility alone preserves Arena layout, snapshot bytes and state hashes.

### Requirement: Portable model import

The content pipeline SHALL accept self-contained glTF 2.0 binary models with triangle meshes, embedded PNG or JPEG images, supported surfaces, skins, morphs and animation. It SHALL expose scene, material, clip, duration and bounds metadata by stable source path. Import, check and build SHALL report unsupported content, invalid references and ambiguous names with file and field or index context.

#### Scenario: Discover and reuse a model

- **WHEN** a valid model with two named scenes and an animated mesh is imported, renamed and then restored by undo
- **THEN** its preview, metadata, usages, prefab overrides and authored references follow each operation and its selectors still resolve

#### Scenario: Invalid or ambiguous data

- **WHEN** a file has an out-of-range accessor, external image URI, unsupported required extension, duplicate clip selector or invalid explicit scene name
- **THEN** the affected operation reports the location and cause, performs no external fetch and publishes neither a partial asset nor a substituted scene or clip

### Requirement: Portable model extensions

The importer SHALL preserve unlit materials, emissive strength, clearcoat, texture transforms and rigid mesh instances with translation, rotation and scale under the supported glTF extensions. It SHALL verify instance accessor types and matching counts and accept opaque or masked batch slots. Unsupported attribute, deformation or blended batch combinations SHALL identify the affected node and binding before publication, including during a material override.

#### Scenario: Transformed instances and an animated neighbor

- **WHEN** an author moves a model with three instanced unlit props and a separate emissive mesh playing a weight clip
- **THEN** all three props follow the model with their individual transforms, the mesh retains its emissive strength and only its morph targets follow the clip

#### Scenario: One image in different roles

- **WHEN** two slots reference the same image with different UV sets, transforms, samplers or color and data roles
- **THEN** the material preview and packaged render retain the correct sampling, UV transform and color interpretation for each binding

#### Scenario: Invalid instance data

- **WHEN** an instanced node has three translations and one scale, or an override requests blending on its masked slot
- **THEN** check and preview reject the specific binding with the source location and retain the previous usable generation

### Requirement: Model resource closure

A published model SHALL resolve only the buffers and images belonging to its validated generation. Import SHALL preserve the selected scene, authored material and clip selectors, default values and the correspondence between animation targets and nodes. An invalid binding or unavailable part SHALL identify the model and resource or binding path.

#### Scenario: Packaged dependency failure

- **WHEN** a published resource reference escapes the generation, an image fails to decode or a buffer view lies outside its supplied bytes
- **THEN** the loader rejects the candidate with the offending path before publishing it, without any external resource request or blank material substitution

#### Scenario: Reused names in a skeleton

- **WHEN** two joints share a display name and only the second is animated
- **THEN** the imported and packaged clip animates that joint by its source identity and preserves the other joint's authored pose

### Requirement: Complete model generations

An asset handle SHALL identify one logical model across loads. Its ready state SHALL cover all required geometry, images and material bindings. Reload SHALL publish a complete validated generation at a frame boundary, preserve the prior usable generation on failure and discard superseded results.

#### Scenario: Races and partial failure

- **WHEN** two reloads overlap, the newer one fails on an image and the older one finishes late
- **THEN** the last published model remains visible, the failing image is identified and a later valid replacement switches all views together under the original handle

#### Scenario: Changed selectors

- **WHEN** a replacement removes a clip or material slot still referenced by a live instance
- **THEN** the error locates the model and consumer selection and the live instance retains the complete previous generation

### Requirement: Shared model resource ownership

Instances and views SHALL share immutable source resources and hold independent poses and overrides. Distinct samplers for one image SHALL retain their own filtering and wrap modes. Unload, cancellation, replacement and scope exit SHALL release each owned resource once after its final consumer retires.

#### Scenario: Overlapping consumers

- **WHEN** two cameras and a thumbnail share a model, two materials use one image with different samplers and a 2D sprite uses the same image content
- **THEN** closing the thumbnail or unloading one instance preserves the other views, their sampling and the sprite, and closing the final consumer releases model residency

#### Scenario: Cancellation before readiness

- **WHEN** a scene closes after geometry is available but while an image is decoding
- **THEN** the partial load and any late result release their resources and cannot repopulate the closed scene
