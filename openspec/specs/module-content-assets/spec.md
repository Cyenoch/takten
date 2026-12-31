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

### Requirement: Editable voxel source

A versioned JSON `.voxel` document SHALL describe a finite grid, scale, pivot, named opaque palette, ordered parts, operations and delivery settings. Part and operation references SHALL use unique stable identifiers. Composition SHALL use grid-aligned transforms, explicit evaluation order and half-open cell bounds. Editor and command edits SHALL retain the source operations and their identities.

#### Scenario: Reorder and revise

- **WHEN** an author changes the label of an eye, inserts an unrelated part before it and adjusts the eye by ID
- **THEN** only the selected recipe changes in the last edit, and reopening the document reproduces the evaluated cells and scale

#### Scenario: Place an asymmetric model

- **WHEN** a model with an off-center half-cell pivot and an asymmetric marking is exported
- **THEN** its authored pivot maps to local zero, the marking stays on its specified side and each grid edge has the declared length in meters

#### Scenario: Inspect an empty draft

- **WHEN** a valid draft has zero occupied cells
- **THEN** editing and inspection report the empty state and a delivery request identifies the empty model before replacing any output

### Requirement: Deterministic voxel composition

The tools SHALL support adding, removing and painting cells with boxes, ellipsoids, axial cylinders, lines and explicit runs. Repetition and reflection SHALL operate on cell centers. Cuts and paint SHALL respect their target owners. Painting SHALL retain occupancy and geometric ownership. A cell query SHALL distinguish the geometric owner from the operation supplying its color.

#### Scenario: Move a painted feature

- **WHEN** a painted eye moves over the face of a solid head
- **THEN** the former location recovers its underlying color, newly covered cells have the eye color, the head retains ownership and the occupied volume is identical

#### Scenario: Overlap and symmetry

- **WHEN** a repeated cut crosses two parts but targets one, and a reflection intersects its own center
- **THEN** the cut affects only its target, each generated coordinate is applied once per operation and all tools resolve the same surviving cells

### Requirement: Bounded voxel evaluation

Source and command validation SHALL report the file, field, failing identifier when present, actual value or extent and applicable rule. It SHALL enforce declared limits on encoded size, dimensions, operation expansion, work and generated resources. Failed edits SHALL be atomic. A valid source that exceeds delivery limits SHALL remain inspectable and editable.

#### Scenario: Reject a malformed operation

- **WHEN** a batch contains a duplicate ID, unknown swatch, invalid parent, unsupported format version or reflected cell beyond the grid
- **THEN** the failure identifies its location and cause and the batch creates no partial source or history entry

#### Scenario: Excessive work

- **WHEN** a small input expands past the visit limit or an alternating solid and air pattern exceeds output capacity
- **THEN** evaluation stops at the relevant bound, reports the limiting resource and preserves the last successful output

### Requirement: Exact voxel surfaces and color

Exact static delivery SHALL represent every solid-to-air face once, including enclosed cavity walls, with outward winding, flat axis normals and original cell colors. Internal contacts between fixed solids SHALL contribute zero surface area. Coplanar color and authoring boundaries SHALL permit a continuous surface. The static asset SHALL be a self-contained indexed triangle GLB with a single opaque material and primitive, suitable for the portable model profile.

#### Scenario: Painted box across edit boundaries

- **WHEN** several adjacent parts form a solid rectangular box spanning editing regions and every other surface cell has a different swatch
- **THEN** the asset has twelve triangles, retains each exposed color at its cell center on all six sides and renders without internal faces or cracks

#### Scenario: Cavity, tunnel and seam

- **WHEN** an author exports a box with a sealed rectangular void, then cuts a passage into it and adds a stepped ledge
- **THEN** the sealed result has twenty-four triangles, the open result exposes the intended passage and interior, and the ledge has continuous shared edges and correctly oriented paint

### Requirement: Voxel delivery budgets

The default profile SHALL preserve exact geometry. A triangle ceiling alone SHALL constrain the final indexed triangles. Only an explicit fitting profile SHALL authorize geometric loss. Fitting SHALL honor any selected reduction regions and retain the pivot, occupied bounds, protected features, required contacts and marked clearances, and enforce declared shape, depth and color thresholds. Every export SHALL retain the full editable source.

#### Scenario: A ceiling leaves room

- **WHEN** the exact model fits an odd ceiling above its triangle count
- **THEN** the compiler delivers the exact model and reports its actual cost without adding faces to reach the ceiling

#### Scenario: Permit a small reduction

- **WHEN** an unprotected corner cell is missing from a solid 8 × 8 × 8 cube and a fitting profile allows filling that notch at twelve triangles
- **THEN** a qualifying box can be exported, the report identifies the filled cell, depth deviation and final count, and an exact re-export restores the notch

#### Scenario: Protect a negative space

- **WHEN** every candidate within the ceiling closes a required handle opening, damages protected paint, detaches a leg or exceeds a quality threshold
- **THEN** the tool reports the rejected constraints and the best evaluated alternatives while retaining prior exports

#### Scenario: Reduce only the base

- **WHEN** a user permits fitting in a detailed plinth under a painted character
- **THEN** the report verifies that the character, its support and the exposed colors outside the selected area match exactly and counts any new boundaries in the total

#### Scenario: Exhaust a different resource

- **WHEN** a candidate fits the triangle ceiling but exceeds an explicit geometry or decoded texture byte limit
- **THEN** the candidate fails that limit even if its compressed file is small

### Requirement: Reproducible voxel delivery evidence

The compiler SHALL report exact and selected costs, reduction settings, occupied bounds, measured changes, triangle and vertex counts, primitive and material counts, geometry bytes, texture dimensions, estimated decoded bytes and encoded GLB size. Final counts SHALL agree with the emitted file. Identical inputs, profile and pinned toolchain SHALL reproduce the same bytes.

#### Scenario: Reconcile the result

- **WHEN** an independent reader opens a validated export and counts its indices and accessor data
- **THEN** the report agrees with the decoded geometry, the GLB needs no external resources and a cache hit reproduces the same delivery evidence

#### Scenario: Explain a failed ceiling

- **WHEN** a user requests a limit below the cost of a nonempty rectangular box or a search ends without an eligible candidate
- **THEN** the report distinguishes a proven lower bound from the lowest evaluated cost and identifies the relevant setting or feature

### Requirement: Stable swatches and palette exchange

Voxel palettes SHALL support independent role IDs, ordered named groups, protected definitions, stepped ramps, duplicate colors, scoped remapping and explicit merges. The tools SHALL exchange versioned palettes and PNG strips and preview bounded palette extraction from images. Every accepted import SHALL store concrete values and update affected references atomically.

#### Scenario: Same color, different roles

- **WHEN** two swatches have equal RGB values and an author reorders a group and changes the metal swatch
- **THEN** the order edit changes zero cells, only references to metal acquire the new value and a later edit to a buried operation still resolves its original role

#### Scenario: Reduce an image to a ramp

- **WHEN** an author extracts up to eight colors from a reference, accepts a three-stop ramp and exports both palette formats
- **THEN** the extracted palette contains at most eight actual colors even when the encoder yields sixteen, the preview identifies quantization and transparency handling, JSON preserves roles and locks and PNG preserves the chosen color order

#### Scenario: Keep accepted values after extraction

- **WHEN** an artist changes one role on a shared palette, accepts the result and deletes the original reference image
- **THEN** every accepted RGB value survives a fresh reopen and the export reproduces the approved colors without decoding the original reference

#### Scenario: Prevent partial remapping

- **WHEN** import or merge exceeds capacity, removes a referenced role without a replacement or changes a protected definition
- **THEN** the operation identifies the missing mapping, excess or lock and every earlier palette entry and recipe remains recoverable

### Requirement: Reproducible voxel modeling operations

The tools SHALL support selection algebra, mask intersection, anchored stamps, distribution, trim, shell, grow, shrink, bounded fill, island cleanup, band and checker paint. Each operation SHALL resolve against a single revision, show affected counts and conflicts, preserve unrelated cells and respect the same bounds, ownership and history as a brush.

#### Scenario: Hollow and refill

- **WHEN** an author shells an isolated 5 × 5 × 5 solid at thickness one and refills the enclosed pocket
- **THEN** the hollow model has 98 solid cells and 27 sealed air cells, and filling restores all 125 solids without affecting exterior air

#### Scenario: Repeat and detach

- **WHEN** an author stamps a colored plank, repeats it, detaches one occurrence and trims unused space
- **THEN** the detached plank can change independently, trim preserves pivot-relative geometry and all surviving masks remain editable

#### Scenario: Preserve an intentional small feature

- **WHEN** cleanup covers a complete two-cell island, a partial component and a protected ornament
- **THEN** the preview identifies all three cases, excludes the partial component and requires a selection respecting protection before committing any removal

### Requirement: Model motion source and stable targets

A versioned project motion document SHALL name one GLB or voxel model and store stable track, target, clip and socket identities. References SHALL survive label edits and compatible reimports. The tools SHALL detect conflicts, missing targets, incompatible rest transforms and ambiguous matches before publishing the changed asset.

#### Scenario: Compatible reimport

- **WHEN** a GLB is re-exported with reordered node indices and the same uniquely identifiable skeleton, scene membership and bind relationships
- **THEN** the existing authored head turn and socket still affect the intended targets, the original GLB stays intact and the preview identifies the resolved targets

#### Scenario: Two possible hands

- **WHEN** a reimport introduces indistinguishable candidates or changes a targeted bone's rest transform
- **THEN** the editor and build name the asset, target and affected tracks, require explicit resolution and retain the previous playable generation

#### Scenario: Several motion owners

- **WHEN** two motion files resolve to one model or a motion file names a missing model
- **THEN** checking identifies the exact conflicting paths or missing reference before any candidate is published

### Requirement: Editable skeletal takes on supplied skins

An author SHALL be able to create a skeletal clip, copy and revise an existing action and export an independent named take on an imported skeleton. Existing scenes, clips, joint relationships, mesh influences, inverse binds, morphs, unrelated channels and source bytes SHALL survive authoring. A take SHALL have unique target-property channels with valid times and a duration consistent with playback.

#### Scenario: Adjust a supplied gait

- **WHEN** an author copies a walk, changes a shoulder rotation in the copy and exports it
- **THEN** a reader can play both takes, the original walk matches its previous samples, the edited bone deforms the original weighted mesh and the unedited channels preserve their values

#### Scenario: Edit an interpolated take

- **WHEN** an author trims, retimes and samples a take with a held position, linear rotation, cubic translation and morph keys
- **THEN** the approved boundary poses, tangents, shortest-arc orientation, morph values and final duration agree after export and import within declared tolerances

#### Scenario: Invalid channel data

- **WHEN** a channel has a zero rotation, colliding encoded times, an invalid tangent, an out-of-range target or an incompatible scene
- **THEN** the failure locates its file, clip, property and key or target, and the original motion remains recoverable

### Requirement: Reuse actions on compatible skeletons

Authors SHALL be able to copy a skeletal action from one project model to another with compatible joint chains. Each selected transform channel and its ancestors SHALL map uniquely with equivalent rest transforms. An accepted copy SHALL carry independent curves, use the destination model's own bindings and disclose all excluded channels.

#### Scenario: Reuse a walk on a different outfit

- **WHEN** a second character has the same rest hierarchy, reordered joint slots, a different mesh and an extra unanimated accessory
- **THEN** the copied walk produces the same model-space poses on mapped joints, the accessory follows its own parent, and editing or removing the source action leaves the accepted copy playable

#### Scenario: Same label with different rest axes

- **WHEN** both characters have an elbow with the same label but a different local rest orientation or an intervening parent
- **THEN** the copy identifies the first incompatible transform and affected tracks and leaves the destination motion intact

### Requirement: Voxel skeleton and whole-part binding

Voxel characters SHALL support a rooted joint hierarchy, rest transforms and explicit whole-part assignments. A delivered character SHALL carry a standard skin with inverse bind matrices, joint indices and unit weight on the assigned joint for each vertex. Mechanical assemblies SHALL also support rigid pivots. Paint SHALL follow its geometric owner.

#### Scenario: Build and rebind an arm

- **WHEN** an author creates shoulder and elbow joints, binds the upper arm and forearm, bends the elbow and moves a wrist plate to the forearm
- **THEN** the rest vertices retain their positions, shoulder motion carries the complete chain, elbow motion carries the forearm and plate, and the plate retains its colors through a round trip

#### Scenario: Detect an incomplete rig

- **WHEN** an author introduces a cycle, a deleted target, a duplicate owner assignment or a visible unbound solid on a skeleton
- **THEN** the tools identify the affected joint and parts, block invalid delivery and let the author repair the source without losing the last good result

#### Scenario: Open a mechanical lid

- **WHEN** a lid with a chosen hinge rotates by ninety degrees
- **THEN** the hinge stays fixed relative to the body and a portable model reader reproduces the arc without requiring a character rig

### Requirement: Motion-aware voxel geometry and budgets

Animated voxel delivery SHALL keep the complete surfaces of independently moving partitions, including both sides of touching solids. It SHALL merge compatible faces within each partition, maintain the selected assignments through fitting and reconcile all final primitives, triangle counts, joint attributes, bind matrices, animation bytes and textures with the emitted file.

#### Scenario: Contact hidden at rest

- **WHEN** two touching cuboids making a single rectangular box are exported statically, then bound to different joints and separated
- **THEN** the static export has 12 triangles, the moving example has 24, both newly revealed sides are complete and the animated export fails a ceiling of 20

#### Scenario: Reduce an animated asset

- **WHEN** a candidate reaches its cost target only by erasing a protected joint interface, changing ownership or closing an essential clearance
- **THEN** the report names the failed constraint and the affected pose or region and preserves the previous accepted model

### Requirement: Explicit collision sources

Authors SHALL be able to name a collision output and select a rigid GLB scene or node set, an independent proxy asset, or evaluated voxel solids. Conversion SHALL preserve metre units, pivot, full affine ancestry, per-instance transforms and outward winding in collider-local space. Selection SHALL resolve unambiguously within the chosen source revision.

#### Scenario: Mirrored instances and an unindexed primitive

- **WHEN** a non-indexed triangle under a translated, mirrored parent occurs twice with different instance translations
- **THEN** both triangles appear once at their transformed locations with the same outward side as the source and with the enclosing body's pose still unapplied

#### Scenario: Repaint a cut doorway

- **WHEN** a voxel arch with a noncentral pivot is painted, then a cell in the opening is filled
- **THEN** paint alone preserves the collision fingerprint and the filled cell changes the hit at its pivot-relative location, independently of the visual delivery budget

#### Scenario: Deformed or unresolved selection

- **WHEN** a selected mesh is skinned, morphed or under a moving node, or reimport leaves two candidates for a selected node
- **THEN** the bake identifies the source, selection and reason and offers a rigid proxy or explicit reselection before replacing the usable result

### Requirement: Bounded physical proxies

A bake SHALL support fixed indexed surfaces, convex hulls and explicit decomposition into individually named convex parts. It SHALL check source work, actual output sizes, finite coordinates and validity in the precision used by physics. Exceeding a limit SHALL report the offending output, measured or required value and limit before publication.

#### Scenario: Open passage and a movable prop

- **WHEN** a designer selects a fixed arch and a separate movable U-shaped prop assembled from three named convex pieces
- **THEN** a probe passes through each opening, hits each side and identifies the relevant part, and selecting a fixed surface for the moving body fails validation

#### Scenario: Approximation exceeds its limit

- **WHEN** the requested decomposition limit is four parts and the candidate contains seven
- **THEN** the preview reports seven against four, allows a simpler selection and publishes zero truncated or substituted pieces

#### Scenario: Precision collapse

- **WHEN** two distinct vertices become coincident at physical precision or all points of a requested hull are coplanar
- **THEN** the tool locates the invalid face or hull and preserves the previous generation

### Requirement: Bake a planar collision mask

An author SHALL be able to select an explicit 2D source frame or mask, alpha threshold, untrimmed pivot and world units per pixel. The bake SHALL preserve holes and disconnected regions in convex parts at collider precision. Atlas layout, visual scaling and frame playback SHALL be independent of the accepted body.

#### Scenario: Repack a trimmed ring

- **WHEN** a cropped frame containing a three-by-three ring with its center empty and a fourth-row pixel touching only at a corner is packed on a different page
- **THEN** both bakes cover exactly nine source cells, keep the center empty and the island separate, and have identical pivot-relative geometry and identity

#### Scenario: Empty or expensive mask

- **WHEN** every pixel is at or below threshold, or the mask exceeds the vertex or piece limit
- **THEN** the tool reports the frame, measured cost and reason and preserves the last accepted shapes

### Requirement: Authoritative effect compositions

A versioned `.vfx.json` asset SHALL own uniquely identified layers in one coordinate space, a finite or sustained lifetime, parameters, event routes, timing, placement and visual keys. Planar layers can reference particle recipes or files. Spatial layers can use rigid models, textured planes and billboards. Both spaces SHALL support compatible programs, materials and baked layers with explicit source references.

#### Scenario: A shared recipe in two layers

- **WHEN** an author reorders layers, changes one start time and edits a shared particle recipe at its source
- **THEN** both layers see the recipe edit, only the selected layer changes time and both keep their original identifiers through save and reopen

#### Scenario: Move an asset with consumers

- **WHEN** an author renames a referenced file and undoes the operation
- **THEN** usages and composition references follow both changes and registered recipe names remain bound to their code definitions

#### Scenario: Upgrade an existing effect

- **WHEN** an author migrates a finite dust ring, a staggered rigid bloom and a composition with shared file and registered sources
- **THEN** the new sources preserve layer IDs, dependencies, timing, placement, seed behavior and sampled output, a second migration changes nothing and a failed migration leaves the affected batch intact

### Requirement: Validate the complete effect before playback

The tools SHALL locate invalid content by document, layer and field. Checks SHALL cover version, unique IDs, source type and availability, finite times, placement bounds, expanded work, compatible material channels and resolvable dependencies. Failed edits and failed replacements SHALL preserve the last accepted generation.

#### Scenario: A later layer is invalid

- **WHEN** the last layer has a duplicate ID, a missing registered recipe, an unknown model slot, invalid keys, an unbounded child or an excessive copy count
- **THEN** checking and preview identify the failing reference or value before any earlier layer of that candidate can appear

#### Scenario: Dependency replacement races

- **WHEN** a new edit fails while a previous texture load is still pending and that older load then finishes
- **THEN** the last complete generation stays visible, the current failure remains identifiable and the late result cannot overwrite current content

### Requirement: Articulated voxel hand recipe

The voxel tools SHALL generate editable parts for either hand from an integer wrist, side and palette choices. Each hand SHALL expose stable part IDs, parent relationships and grid joint pivots for a palm, three independent segments per finger and two segments for the thumb.

#### Scenario: Mirror a resting hand

- **WHEN** the author generates hands facing along opposite X directions with palms down
- **THEN** both thumbs extend toward negative Z, the longest finger reaches nineteen cells from the wrist and the four fingers touch along faces with staggered knuckles, tapered tips and distinct owners

#### Scenario: Pose a single finger

- **WHEN** an author moves the proximal part of one finger after reopening the model
- **THEN** its intermediate and distal parts follow while the palm and neighboring fingers keep their placement and colors

### Requirement: Elongated voxel grids

The voxel document and editing tools SHALL support one to 256 cells per dimension with at most 2²¹ cells in total.

#### Scenario: Author a full arm span

- **WHEN** an author edits a 192 × 100 × 84 grid and draws a line from the first to the last column
- **THEN** the line covers all 192 columns and a round trip preserves both endpoints

#### Scenario: Bound memory before replay

- **WHEN** the grid dimensions exceed the axis or total cell budget
- **THEN** the document reports a size error before replay

### Requirement: Split touching voxel parts

The voxel edit command SHALL divide one part or a selected region of it at ordered whole-cell planes on X, Y or Z. Each band SHALL become an independently addressable child. The edit SHALL preserve occupancy, swatches, placement and existing joint assignments. An empty band, duplicate ID, invalid plane or protected edit SHALL fail atomically.

#### Scenario: Split a painted panel

- **WHEN** an author divides a region of a rotated panel at three planes
- **THEN** the four pieces touch, the frame keeps its previous owner and the new pieces can be moved independently after saving and reopening

#### Scenario: Split an animated object

- **WHEN** an author splits a bound part, splits a child again and saves the project
- **THEN** every resulting piece follows the original joint until reassigned, and undo restores the model and rig together

### Requirement: Contact shading for voxel cuts

Authors SHALL be able to mark cuts with fine contact shading. The editor and delivered texture SHALL shade matching cut surfaces only where they touch in the authored pose. The marked edges SHALL preserve swatch colors at cell centers, occupied volume, silhouette and the geometry of an unmarked split.

#### Scenario: Separate and rejoin

- **WHEN** an author slides one piece away, places an unrelated or copied piece against the old cut and then restores the original
- **THEN** the line disappears at separation, stays absent on incidental contact and returns along the reunited faces

#### Scenario: Subdivide a touching piece

- **WHEN** an author divides an adjacent piece again with shading off
- **THEN** the new cut has no line and the existing marked boundary continues across the new pieces

#### Scenario: Export a rectangular solid

- **WHEN** an artist exports a solid cuboid cut into four bands
- **THEN** the static result uses twelve triangles, while four separate joint assignments retain both side walls at each cut

### Requirement: Reusable typed effect sources

An author SHALL be able to expose named inputs, defaults and bounds, reuse modules and material graphs, and bind values from instance parameters, events, curves and particle attributes. Each declaration SHALL have one editable owner. Serialized graphs SHALL identify nodes and ports independently of canvas layout. Generated output SHALL identify its originating revision and source paths.

#### Scenario: Edit an instance without forking its source

- **WHEN** two effects share a heat module and one overrides intensity, then the shared color curve is edited
- **THEN** both samples reflect the new color, the override remains local, and moving graph nodes without changing connections preserves the compiled behavior

#### Scenario: Diagnose a graph at its source

- **WHEN** a proposed graph uses a missing port, incompatible space, recursive reference, out-of-range value or too many resources
- **THEN** validation names the asset, layer, node, port or reference chain and violated rule, the previous generation remains playable and a late dependency cannot publish the rejected graph

#### Scenario: Reuse a registered recipe

- **WHEN** an author references a code-defined recipe, edits a file-defined module and inspects the resulting effect
- **THEN** the editor links to the recipe declaration, stores only the reference and local settings, and reports the same dependency set and defaults as a saved build

### Requirement: Reviewable effect bakes

An author SHALL be able to bake selected visual layers to timed transparent frames with fixed framing, pivot and color handling, bounded output and source provenance. A bake SHALL declare its camera, time interval, frame rate, seed, input trace, quality, source digests and tool profile. Reusing the accepted frames SHALL preserve their exact bytes. Interactive inputs that remain live SHALL be identified.

#### Scenario: Preserve motion across a loop

- **WHEN** a one-second loop at 24 frames per second is baked, packed and played over light and dark backgrounds
- **THEN** the sequence contains 24 samples with one stable origin, shows no duplicated endpoint or visible alpha fringe, and the displayed phase matches the source within one sample interval

#### Scenario: Preserve the orthographic footprint

- **WHEN** a reviewed square capture with orthographic height 6 is played at its original camera and sample times in preview and a release
- **THEN** its full frame spans six world units on each axis about the center pivot, the visible subject matches the live layer's position, extent and motion, and any authored layer or anchor scale multiplies this base size

#### Scenario: Keep live interaction

- **WHEN** the plume in a shattering effect is replaced with a reviewed bake and the hit direction and camera change
- **THEN** the live impact still starts on the newly struck surface, the plume follows its declared viewing and placement policy and an incompatible viewing range or attempted bake of an unbound scene refraction reports the affected layer

#### Scenario: Invalidate and publish atomically

- **WHEN** a dependent curve changes during export, a render is cancelled, a page overflows its allowance or a write fails
- **THEN** no incomplete sequence becomes selectable, the prior accepted frames and references remain valid for their recorded inputs, stale inputs are identified and retrying the accepted request creates one complete result

### Requirement: Model texture residency accounting

Model admission SHALL reserve source and staging capacity before transferring model parts. Before publication or upload, the device estimate SHALL include the model buffers and each distinct texture allocation with all its mip levels. Live revisions SHALL retain their reservations through the last reader.

#### Scenario: One image has several bindings

- **WHEN** two model instances share a color image through different wrap modes and UV transforms, and the same image also supplies a linear map
- **THEN** the source budget includes the decoded image once and the device budget includes one color allocation and one linear allocation
- **AND** an independently allocated base-only version adds only its base level, and an image without a bound texture consumes only decoded capacity

#### Scenario: A replacement misses by one byte

- **WHEN** a held revision leaves one byte too little for a candidate with its own image storage
- **THEN** the loader reports the path, required and available device bytes, releases the candidate and preserves the held revision
- **AND** the candidate fits when the final reader of the held revision retires

#### Scenario: Recover a live model

- **WHEN** a device loses its textures and recreates them from a live source
- **THEN** the model retains one reservation through recovery and final release returns the capacity for reuse

#### Scenario: WebGPU widens joints

- **WHEN** a model uses unsigned byte joint indices and a WebGPU renderer expands the buffer on first draw
- **THEN** admission includes the expanded size and the same estimate applies after restoration
- **AND** a shared attribute is charged once across all meshes of the revision

#### Scenario: WebGL2 takes over at startup or after device loss

- **WHEN** WebGPU is requested and WebGL2 opens instead, including after recovery
- **THEN** admission, transfer limits and diagnostics use the connected renderer's layout for each live revision and each new load
- **AND** WebGL2 draws both previously uploaded and untouched models with the original attribute types and counts their original bytes without WebGPU padding
- **AND** a load finishing during recovery waits for the selected renderer or fails with the recovery error

### Requirement: Mixed vertex component types

The model compiler SHALL preserve mixed vertex component types without requiring a copy of the entire vertex record per component type on the device.

#### Scenario: Integer colors with floating-point positions

- **WHEN** a primitive has floating-point positions and normalized unsigned integer colors in a core glTF asset
- **THEN** the packaged model retains the values and normalization of both streams and can upload each once within their combined size including alignment

### Requirement: Author skinned parts on one model

A skinned model SHALL support named triangle ranges that require equipment flags and can be covered by other flags. Import SHALL batch compatible parts for a common skin and material before playback while preserving joint indices, weights, inverse binds, clip targets, named part membership and material boundaries.

#### Scenario: Fit the same pack over two shirts

- **WHEN** a model supplies a base shirt, a coat, a pack, straps for each upper body, hair and a helmet
- **THEN** all eight selections use one copy of each supplied piece and the same rig and clips
- **AND** the coat covers the shirt, the helmet covers the hair and the pack uses exactly the straps fitted to the selected upper body

#### Scenario: Preserve standalone inspection

- **WHEN** an author opens the default character in a model viewer and then imports the same file with optional parts
- **THEN** the default actor is clothed, its hierarchy and animation targets match the imported actor, and optional parts are available from the same asset

#### Scenario: Invalid part data

- **WHEN** a range overlaps another, splits a triangle, exceeds its primitive, names conflicting flag conditions or targets an incompatible skin
- **THEN** the failure identifies the model and affected field or binding before publishing the candidate
- **AND** the previous usable generation remains available

### Requirement: Named model parts through batching

A delivered model SHALL retain author-selected names on a mesh-bearing node or individual primitive and named ranges of triangles inside a merged primitive. A primitive declaration SHALL take precedence over a node default. Matching names on disjoint ranges SHALL select their union. Untagged gaps SHALL remain outside that selection.

#### Scenario: Rebuild a merged mesh

- **WHEN** a model joins a handle, its base and a surrounding object in one material and the author exports a revision with different geometry and reordered nodes
- **THEN** the same part name addresses just the tagged handle and base in both revisions, including in a scene that reuses the mesh
- **AND** the ordinary material draw remains batched

#### Scenario: Invalid range or name

- **WHEN** an author supplies a blank or oversized name, overlaps ranges, splits a triangle, supplies conflicting declarations or overruns the index or nonindexed vertex stream
- **THEN** compilation or loading identifies the asset and offending field before publishing the generation

#### Scenario: Missing part on replacement

- **WHEN** a replacement for a selected model drops a named part used by a direct selection
- **THEN** the binding error identifies the asset and part and the replacement cannot silently select a different surface

### Requirement: Layered machine source closure

Document and typed machine sources SHALL resolve an ordered, bounded set of layers against one revision of the actor, clips, parameters, joints and reference takes. Masks SHALL expand descendants before exclusions and combine joint weights with the clip mask. Invalid references, conflicting drivers and capacity failures SHALL identify the responsible asset, actor or layer and field before publication.

#### Scenario: Compile a repeated machine

- **WHEN** two layers reference the same machine under distinct IDs and a shoulder mask includes descendants but excludes a hand
- **THEN** both keep independent bindings, the excluded hand retains its underlying local channels and equivalent typed and document sources produce the same mask after reimport with reordered joint indices

#### Scenario: Reject an invalid layer

- **WHEN** an author supplies duplicate IDs, nested or recursive layers, a forward or cyclic sync, a nonnumeric weight parameter, weight outside 0..1, an invalid joint, an extra root track or a zero-scale additive reference
- **THEN** the offending layer and path are reported before activation and the previous playable generation survives

#### Scenario: Exhaust the actor budget

- **WHEN** a profile allows a base and two added machines per actor and the selected closure needs three added layers or exceeds total binding slots
- **THEN** the report identifies required and available capacity without publishing a partial binding

### Requirement: Loss review for derived map revisions

Every regeneration route SHALL check the last accepted generation against current files, preview destructive changes and publish one complete accepted revision including overrides, metadata, sidecars and references.

#### Scenario: Protect an older project

- **WHEN** a previously generated map has unexplained local differences or lacks provenance and differs from a clean rebuild
- **THEN** automatic generation preserves the existing bytes, explains the uncertainty and offers adoption as local work or reviewed replacement

#### Scenario: Interrupt or race a rebuild

- **WHEN** another writer updates a dependency after preview or publication is interrupted between files
- **THEN** a stale apply fails before publication and recovery exposes either the prior complete revision or the accepted complete successor, with a retry producing one result

### Requirement: Measured sprite atlas grouping

Atlas planning SHALL offer repeatable groupings from recorded co-use, sampling and residency constraints. Authors SHALL see projected page bytes, boundaries and measured before-and-after results before retaining a plan.

#### Scenario: Trade upload cost for fewer changes

- **WHEN** two often-adjacent sprites can share a page but a third uses incompatible sampling or independent unloading
- **THEN** the preview explains the separation, keeps the declared memory budget and reports measured page transitions, uploads and draw changes after replay

### Requirement: External map fidelity by feature and location

A map import SHALL publish a source-located coverage report for visuals, collision, object data and transforms. It SHALL preserve supported semantics and prevent publication of unexplained losses or unapproved approximations.

#### Scenario: Exercise a Tiled feature matrix

- **WHEN** a map combines isometric tileset collision, parallax, nonstandard rotations, image-collection animation, color keys and template instances
- **THEN** collision and template identities survive conversion, transformed pixels and cue times match reference samples and each unrepresentable feature blocks exact delivery with a located explanation

#### Scenario: Exercise LDtk layer semantics

- **WHEN** overlapping and hidden layers have independent offsets and rule-generated tiles
- **THEN** the effective order, visibility, offset and generated tiles match exported references and a missing rule result identifies its level and layer

### Requirement: Reviewable image and skeletal reimport

Every source version SHALL expose exact, converted, unsupported and restricted features before writing. Stable source identities SHALL preserve local bindings, cues and overrides through reimport, with conflicts requiring an explicit decision.

#### Scenario: Revise a layered sprite

- **WHEN** Aseprite layers change order and an artist removes one tagged slice referenced by a local event
- **THEN** surviving tags, slice pivots, durations and bindings stay attached, the orphan is identified and cancellation preserves the last playable revision

#### Scenario: Choose an authorized interchange route

- **WHEN** a source requires an unavailable or restricted decoder or runtime
- **THEN** the report identifies the affected format and allowed export alternatives and preserves the prior assets without packaging the restricted component

### Requirement: Media costs for the selected release

Media inspection SHALL link each shipped variant to its source, logical asset, target, package and actual disk bytes. It SHALL distinguish transfer, decoded, peak upload and estimated GPU bytes, expose unavailable estimates, and report oversized color images and uncompressed audio with their location and cost.

#### Scenario: Inspect a large image and its fallback

- **WHEN** a low-tier build ships a 4096-square ordinary color image with a compressed variant and a conventional fallback
- **THEN** the report flags the edge above 2048, charges both disk files, lists base and mip estimates separately and identifies the runtime path verified for that target
- **AND** an unsupported compressed path selects the declared fallback once without a second resident full-size half-float color image

#### Scenario: Audit a loop and its published encoding

- **WHEN** one loop is explicitly kept as WAV and another is delivered as MP3
- **THEN** the report identifies the actual uncompressed bytes and policy, validates duration, loop points and encoder delay against the logical references and locates an invalid loop before publication

#### Scenario: Interrupt media replacement

- **WHEN** an asset dependency changes during staging or a selected variant fails validation
- **THEN** the previous complete release stays available, no revision mixes old and new inputs and rebuilding from the updated revision charges only the new files

### Requirement: Account for shared remote assets

The target report SHALL show the cold download size of each remote subpackage and the combined size of their distinct delivered files. It SHALL retain contributing logical sources and keep remote transfers separate from local package limits.

#### Scenario: Two groups share one delivered texture

- **WHEN** two remote subpackages each require the same 40 KiB texture and have 10 KiB and 20 KiB of unique files respectively
- **THEN** their individual cold downloads are 50 KiB and 60 KiB, the combined download is 70 KiB and the texture points to both groups
- **AND** a separately shipped local copy counts once toward its local package even when its contents match the remote file

### Requirement: Linear HDR Environment Asset Pipeline

`@takten/assets`, `@takten/media`, and the 3D renderer MUST support `.hdr` (Radiance RGBE) and `.exr` linear high-dynamic-range environment assets with structural validation, linear float decoding, and explicit memory budget accounting.

#### Scenario: HDR environment preserves luminance above unity

- **WHEN** a project loads a `.hdr` or `.exr` environment asset into `Environment3D.image` or `Sky3D.image` on a host with `halfFloatTargets`
- **THEN** the renderer uploads linear half-float (`RGBA16F`) texels preserving radiances above `1.0` for PMREM prefiltering and sky display, and records exact GPU bytes in the resource ledger

#### Scenario: Malformed HDR or EXR asset fails explicitly with file context

- **WHEN** build compilation or runtime loading encounters a truncated, unsupported compression, or non-finite `.hdr`/`.exr` payload
- **THEN** the loader fails explicitly with the asset path and diagnostic reason rather than substituting silent black data

#### Scenario: Hosts without half-float render targets use deterministic LDR fallback

- **WHEN** a target device reports `halfFloatTargets === false`
- **THEN** the renderer converts the HDR environment using a deterministic bounded exposure/RGBM-compatible range into `UnsignedByteType` targets so IBL remains finite and leak-free

### Requirement: Directional sprite frames

Authors SHALL be able to derive a set of frames from selected model actions and an ordered list of headings. The set SHALL share an orthographic scale, ground pivot, canvas and padding across actions, headings and batches. Each frame SHALL identify its source revision, action, heading, sample time, duration and logical anchor.

#### Scenario: Turn a character carrying a long weapon

- **WHEN** a loop of 18 samples is baked at eight headings with a shield on one arm and a weapon on the other
- **THEN** all 144 samples retain their handedness, depth ordering and common ground origin, including across page boundaries
- **AND** a locked frame that would clip the weapon or its declared outline identifies the affected heading, sample and excess before publication

#### Scenario: Choose the subject

- **WHEN** an artist chooses a scene placement with a separately attached head
- **THEN** the reviewed attachment follows its evaluated socket transform and participates in framing and occlusion
- **AND** choosing the model asset alone renders its own contents and exposes the difference in scope

### Requirement: Rebuildable sprite clips

A bake SHALL produce ordinary sprite textures and timed clips with a traceable regeneration source. It SHALL publish one complete reviewed generation, preserve unrelated files and reproduce the same bytes for the same inputs and pinned tools.

#### Scenario: Preserve timing and alignment

- **WHEN** a 0.6 second loop has 18 equal samples and runs at 60 simulation steps per second
- **THEN** the clip plays for 36 steps (36,000 animation ticks), two steps per image, with one visit to the first image per cycle
- **AND** restoring the trimmed frame on any page places each opaque pixel at the same logical offset as the original image

#### Scenario: Regenerate a shorter set

- **WHEN** an artist replaces an earlier export with fewer headings
- **THEN** only obsolete files owned by the prior generation retire after successful publication
- **AND** a write failure, edited output or changed source preserves the previous complete generation and identifies the conflict

### Requirement: Quantized and Meshopt-Compressed Model Assets

`@takten/media` and `@takten/assets` MUST support offline `KHR_mesh_quantization` and `EXT_meshopt_compression` with vertex-cache optimization during model compilation, recording both compressed transfer size and decoded GPU buffer size in `ModelDescriptor3D`.

#### Scenario: Compiled model shrinks delivery bytes while preserving bounded vertex precision

- **WHEN** `compileModel` compiles a rigid or skinned GLB with compression enabled
- **THEN** vertex attributes are quantized within configured position/normal/UV tolerances, reordered for post-transform vertex cache locality, compressed with `EXT_meshopt_compression`, and validated by `gltf-validator`

#### Scenario: Model descriptor tracks decoded device bytes accurately

- **WHEN** a Meshopt-compressed model is loaded at runtime
- **THEN** `ModelBudget` reserves transfer bytes from the compressed buffer size and GPU device bytes from the uncompressed accessor byte size declared in the descriptor

### Requirement: Deterministic Offline MikkTSpace Tangent Generation

Model compilation MUST generate deterministic `TANGENT` attributes using MikkTSpace for normal-mapped triangle primitives that supply `POSITION`, `NORMAL`, and `TEXCOORD_0` without an authored `TANGENT` attribute.

#### Scenario: Normal-mapped mesh without tangents receives MikkTSpace tangents at build time

- **WHEN** `compileModel` processes a normal-mapped primitive lacking `TANGENT`
- **THEN** the compiled primitive includes a validated unit `VEC4` `TANGENT` attribute (with handedness in `.w`) identical across repeated builds

#### Scenario: Existing authored tangents are preserved intact

- **WHEN** an input GLB primitive already provides valid `TANGENT` data
- **THEN** `compileModel` preserves the authored tangents without overwriting them

### Requirement: Expanded glTF 2.0 PBR Material Profile

The model profile (`packages/tools/media/src/models/profile.ts`) MUST accept `KHR_materials_ior`, `KHR_materials_specular`, `KHR_materials_sheen`, `KHR_materials_iridescence`, `KHR_materials_anisotropy`, `KHR_materials_transmission`, and `KHR_materials_volume`, while splitting shared textures whose color and linear-data roles conflict.

#### Scenario: Shared texture across sRGB and linear PBR extension slots is split automatically

- **WHEN** a glTF material references the same texture index in both an sRGB slot (such as `sheenColorTexture` or `specularColorTexture`) and a linear data slot (such as `sheenRoughnessTexture` or `anisotropyTexture`)
- **THEN** `splitTextureRoles` assigns distinct texture indices so runtime color-space bindings never conflict

#### Scenario: Unsupported or external-URI extensions continue to fail explicitly

- **WHEN** an input model declares an unapproved glTF extension or an extension with external URIs
- **THEN** `checkProfile` rejects the model with the exact JSON pointer and extension name

### Requirement: Voxel PBR Swatches and Offline Baked Corner AO

The `.voxel` schema and GLB exporter MUST support optional per-swatch PBR properties (`roughness`, `metalness`, `emissive`, `emissiveIntensity`) and opt-in deterministic 8-neighbor corner ambient occlusion with anisotropy-free quad triangulation.

#### Scenario: Matte-only voxel assets preserve existing single-atlas output

- **WHEN** a `.voxel` document uses only plain `#rrggbb` hex palette entries and disables baked corner AO
- **THEN** `encodeVoxel` emits a single albedo PNG atlas without extra metallic-roughness or emissive textures

#### Scenario: Metallic and emissive voxel swatches pack compact PBR maps

- **WHEN** a `.voxel` palette specifies non-default `roughness`, `metalness`, or `emissive` on one or more swatches
- **THEN** `encodeVoxel` emits matching packed `metallicRoughnessTexture` (G=roughness, B=metalness) and/or `emissiveTexture` atlases with `KHR_materials_emissive_strength` when `emissiveIntensity > 1`

#### Scenario: Baked voxel corner AO flips quad diagonals to prevent shading anisotropy

- **WHEN** baked corner AO is enabled during voxel meshing
- **THEN** each face corner evaluates deterministic 8-neighbor occlusion (`side1 && side2 ? 0 : 3 - (side1 + side2 + corner)`), greedy merging merges only AO-compatible cells, and each quad splits along the diagonal minimizing occlusion anisotropy

### Requirement: Offline normal-variance roughness mipmap prefiltering

When `@takten/media` prepares 3D textures or glTF model materials with pre-baked mipmaps that pair a tangent-space normal map with a metallic-roughness map, the pipeline SHALL support deterministic offline variance prefiltering that measures each normal mip level's sub-texel mean vector length before renormalization and folds the lost normal variance into the paired roughness mip levels. Color mipmap chains SHALL downsample in linear light before transfer encoding.

#### Scenario: Paired high-frequency normal and smooth roughness maps across mip levels

- **WHEN** a 3D material pairs a high-frequency checkerboard-bump normal map with a uniform low-roughness (`0.1`) metallic-roughness map and enables mipmap variance prefiltering across two repeated builds
- **THEN** both builds emit identical deterministic bytes, base level `0` preserves the authored `0.1` roughness, coarser mip levels increase roughness monotonically according to sub-texel normal dispersion, and flat normal regions keep their original roughness unchanged

### Requirement: Pre-baked multi-mip compressed textures for 3D delivery

`@takten/media/textures` and `@takten/media/models` SHALL support deterministic offline multi-mip ASTC encoding (`4x4` through `12x12`) for 3D color textures with linear-light mip downsampling and conventional image fallbacks. Loaders SHALL reject corrupt or truncated containers with the asset path before GPU upload, and residency accounting SHALL report actual compressed mip-chain bytes.

#### Scenario: Build and validate a multi-mip NPOT 3D ASTC asset

- **WHEN** a project configures `@takten/media/textures` with `mipmaps: true` and `block: "8x8"` for a 300×180 terrain texture and a glTF model color image, then builds twice
- **THEN** both builds emit identical deterministic multi-mip compressed payloads covering every NPOT level down to `1x1` alongside their fallback images, a truncated payload fails load with the offending path, and numeric data maps reject large-block lossy compression rules

### Requirement: Generated rigid model levels

A project SHALL be able to derive a cheaper display model from a rigid GLB at build time. Development, checks and releases SHALL use the selected target's model bytes and the declared reduction settings. A recipe MAY select a single scene. The generated model SHALL preserve the selected nodes, placement pivots, material selectors, part selections, instance order and transforms. Collision, navigation, authoring and exact inspection SHALL continue to use the original geometry.

#### Scenario: A tree and a selectable prop share a model

- **WHEN** a scene requests a reduced level for a repeated tree beside a merged prop with named triangle ranges
- **THEN** the base uses fewer submitted triangles, preserves every instance and exposes the same selectable parts and material slots
- **AND** the selected near geometry, transformed simulation surfaces and source document retain their original values

#### Scenario: A source or recipe changes

- **WHEN** a source, an effective target override or a reduction setting changes during development
- **THEN** the next successful build publishes the matching descriptor and private buffers together and rechecks the selected pair
- **AND** a failed replacement keeps the previous complete generation available

### Requirement: Coverage and error of generated levels

A generated level SHALL preserve the UV mapping, alpha cutoff, vertex alpha and geometry of masked cutouts, the complete geometry of blended surfaces and the local heights of foliage anchors. The build SHALL certify geometric deviation in both directions for the selected surfaces in model metres, including instance scale. Invalid selectors, unsupported deformation and failed certification SHALL identify the relevant asset and binding before publication.

#### Scenario: Cutouts share a batch with solid branches

- **WHEN** a subtree with folded leaf cards, solid branches, normalized colors, instanced transforms and a separate translucent slot is reduced
- **THEN** the cards retain their texture samples and holes, translucent triangles stay in source order and surviving vertices retain their original attributes
- **AND** a branch outside the declared error bound in either direction cannot be published as a valid reduction

#### Scenario: Nearby copies overlap

- **WHEN** an instanced primitive in a generated model exceeds the distance bound but a different instance covers that location
- **THEN** verification fails for the offending instance and identifies its scene binding

#### Scenario: A source cannot provide the requested level

- **WHEN** a recipe names an unavailable source, a deforming mesh or a model with no eligible reduction
- **THEN** the build reports the model and reason and leaves the original source intact

### Requirement: Bake lighting from resolved scene inputs

Authors SHALL be able to produce a directional shadow field or a diffuse probe field from explicit stationary inputs in one scene revision. The bake SHALL honor selected model scenes, placements, applicable surface settings and emitter transforms. A selected input the baker cannot represent SHALL be identified before publication.

#### Scenario: Two occurrences of one model

- **WHEN** two differently transformed instances share a model and one overrides a material, and the author selects both for a probe centered in a rotated room
- **THEN** the result matches an offline bake of both effective surfaces and lights in the volume's local frame, including the override
- **AND** changing only lamp intensity reuses the surface capture while updating the irradiance

#### Scenario: Check a directional field

- **WHEN** an author bakes a roof and a doorway for a directional light from a scene with unsaved placement changes
- **THEN** the shadow field uses those world placements and agrees with the selected light direction, texel size and height unit across the doorway
- **AND** repeating the bake after saving the same inputs yields equivalent field samples

### Requirement: Model load admission

Model loads SHALL wait for available concurrency without a limit on the number of queued groups. A waiting request SHALL consume neither an active load permit nor a model byte reservation.

#### Scenario: Request a large model catalog

- **WHEN** a scene and a preparation scope request overlapping sets of models that fit the byte budgets and exceed the available load permits
- **THEN** each distinct model revision loads once, at most `maxLoads` models load at a time and all retained requests complete as permits become available

#### Scenario: Change scenes and supersede queued work

- **WHEN** a scene releases its last interest in a waiting model or a newer revision supersedes a queued replacement
- **THEN** the abandoned request performs no model I/O, surviving consumers keep their shared requests and the next scene can use the released capacity

### Requirement: Scoped spatial prefetch and bounded residency

The asset service SHALL combine visible, shadow, preparation and speculative demand by source revision. It SHALL bound concurrent loads, reserved and resident bytes and uploads per frame across consumers. Each request SHALL be cancellable independently. Eviction SHALL be restricted to unreferenced resources. Reports SHALL expose demand, actual usage, reservations, peaks, refusals and release reasons.

#### Scenario: Prepare a large view over multiple transfer slices

- **WHEN** required models, including multiple uses of one source, span many upload slices
- **THEN** preparation SHALL share uploaded resources and resume pending transfers without resampling every visible actor for each slice
- **AND** it SHALL check cancellation and device ownership after yielding and refresh the view from live components before compilation

#### Scenario: Prepare after displaying a view

- **WHEN** a temporary scene prepares several slices of models on the same device as a displayed scene
- **THEN** both scenes reuse completed transfers, including those made before the temporary scene existed
- **AND** the first live frame can publish all prepared models without paying for their transfers again
- **AND** a live frame supersedes suspended preparation on the live scene while an independent temporary scene can continue

#### Scenario: Retire a scene after its presentation has been released

- **WHEN** the rollback window closes after the last presentation reader has released a source
- **THEN** the scene manager identifies outgoing and retained handles without starting transfers
- **AND** a later visit loads the mandatory base again while unused detail stays deferred

#### Scenario: Cancel one of two readers

- **WHEN** opposing cameras request the same deferred level, one turns away during decoding and a held target retains the previous version
- **THEN** the shared dependency loads once, the remaining request completes, the held reader retains its version and removing the final consumer releases each owned resource once after outstanding reads retire

#### Scenario: Leave before completion

- **WHEN** the last requester cancels, exits its scene or closes its scope while a package, image or upload is pending
- **THEN** queued work stops, cancellable work is interrupted and any late completion releases its resources without publishing, reviving an owner or disturbing an independent request

#### Scenario: Fill the budget during refinement

- **WHEN** two views, a preparation set and speculative neighbors compete under a constrained profile, including one payload larger than the frame upload allowance
- **THEN** required coverage takes precedence, shared storage counts once and the recorded high-water marks including temporary and retiring versions stay within the configured limits
- **AND** the large transfer spans bounded submissions or reports its required and available capacity, and a refused refinement can proceed after capacity returns

### Requirement: Atomic spatial representation publication

A level or replacement SHALL become selectable at a presentation boundary only with its complete, compatible dependency set and current device resources. While data is missing or rejected, each affected view SHALL retain valid coverage from a previous complete selection or a declared resident base. Missing mandatory coverage SHALL prevent initial publication with a located error.

#### Scenario: Deliver connected levels out of order

- **WHEN** geometry arrives before a required texture and the connecting terrain edge, and a replacement overtakes the request but fails validation
- **THEN** live views retain complete surfaces without a gap, partial material or duplicate geometry, the failure identifies the affected version and the late request cannot replace it
- **AND** the next successful revision becomes eligible for all refreshing views together while a held view keeps its published sample

#### Scenario: Recreate the device during a swap

- **WHEN** a graphics device is replaced while an upload is pending and a newer complete source is available
- **THEN** old device work cannot publish, the first recovered picture uses compatible resources from the current revision or reports unavailable coverage, and simulation continues independently

#### Scenario: Reject an incomplete base

- **WHEN** a required base fails decoding or its smallest complete representation exceeds the available budget
- **THEN** initial readiness fails with the group, dependency and cause or required and available bytes, and any earlier valid presentation remains usable

#### Scenario: An editor vetoes a staged first load

- **WHEN** a tool withdraws a candidate at the publication boundary and its cancellation callback throws
- **THEN** the registry releases the candidate, records the failure and settles waiting readers with the asset path and cause
- **AND** if the callback started a newer load or installed a value synchronously, the waiting readers follow that successor and the cleanup error cannot replace it
