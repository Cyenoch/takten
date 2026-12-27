# Spec Delta

## ADDED Requirements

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
