# Spec Delta

## ADDED Requirements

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
