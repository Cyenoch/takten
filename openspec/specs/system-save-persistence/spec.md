# Save & Persistence

## Purpose

`@takten/save` owns slots, settings, encoding, validation and migrations. ECS owns raw world snapshots. Platform owns local storage and lifecycle notifications. Cloud transport and the save server own synchronization and authenticated revision storage.

## Requirements

### Requirement: Versioned saves and migrations

The system SHALL store an explicit schema version and compatibility information and validate decoded payloads, run ordered migrations and report invalid, unsupported or corrupt data with slot and format context. The system SHALL preserve old data if loading or migration fails.

#### Scenario: Versioned saves and compatible snapshots

- **WHEN** a test will save a world with active systems, load it into a new app and compare at least 120 subsequent step hashes
- **THEN** Exercise one migration and an incompatible snapshot and verify contextual errors and preservation of the last valid record.

### Requirement: Compatible snapshots and settings

The system SHALL separate player settings from simulation snapshots. Restore deterministic state together with required compatibility metadata and rebuild derived caches. The system SHALL reject incompatible scene or asset revisions before installing a snapshot. Games MUST be able to choose which component and asset data a save includes. The system SHALL define the autosave trigger and completion semantics independently of the simulation clock.

#### Scenario: Versioned saves and compatible snapshots

- **WHEN** a test will save a world with active systems, load it into a new app and compare at least 120 subsequent step hashes
- **THEN** Exercise one migration and an incompatible snapshot and verify contextual errors and preservation of the last valid record.

### Requirement: Atomic writes and lifecycle flushes

The system SHALL commit saves atomically and flush eligible pending writes at lifecycle boundaries and distinguish durable completion from queued work. The system SHALL use revisions or ownership guards for competing writers and leave the last complete save recoverable on failure.

#### Scenario: Atomic writes and lifecycle flushes

- **WHEN** a process is interrupted during a directory commit on an already mirrored record, including a torn write during a multi-slot transaction
- **THEN** The store SHALL reopen the complete previous or new state. It SHALL write the new directory generation to the other key before mirroring it to the current key, and SHALL clean up obsolete payloads only after both writes succeed.

#### Scenario: Force quit after a successful flush

- **WHEN** a device is force-quit after a successful flush
- **THEN** The record SHALL survive when the game reopens.

#### Scenario: One copy of a mirrored directory is damaged or missing

- **WHEN** either directory copy becomes unreadable or goes missing after a fully mirrored commit
- **THEN** The store SHALL read the latest committed state from the intact copy and restore both copies on its next successful write. If either readable copy uses an unsupported format, it SHALL report `NEWER`.

#### Scenario: One legacy directory copy survives an upgrade

- **WHEN** the sole readable directory lacks the mirrored marker and its sibling is corrupt or missing, including when the first publication of a legacy upgrade tears
- **THEN** The store SHALL report `CORRUPT`, preserve payloads, and require explicit salvage. The legacy `/0` initialization record at generation 0 with no sibling SHALL remain readable. Two intact legacy copies SHALL select the highest generation and upgrade on the next successful write.

#### Scenario: No readable directory copy survives

- **WHEN** no readable directory copy survives and the profile is outside first-write initialization
- **THEN** The store SHALL report `CORRUPT` and refuse directory-dependent writes without changing payloads. An explicit rebuild SHALL salvage the latest intact payload independently for each supplied slot and mirror the rebuilt directory. Rebuild requires the full inventory and discards directory-only metadata, so it may produce a different state from the last committed transaction.

#### Scenario: Rebuild finds occupied storage without an intact revision

- **WHEN** a named slot has occupied payload storage but rebuild cannot salvage a revision
- **THEN** The store SHALL retain evidence of the occupied slot, report `unreadable`, and protect the payload bytes from ordinary writes. A slot with no payload storage in the bounded scan SHALL remain empty. The scan SHALL include the recorded high-water mark when a directory survives.

#### Scenario: Rebuild finds a newer payload alongside older revisions

- **WHEN** the bounded rebuild scan finds checksummed payloads for a newer version of the same save kind
- **THEN** The store SHALL select the highest future revision, breaking ties by highest payload number, even when older-format revisions are intact. It SHALL report `newer`, reserve the scanned payload numbers, and refuse writes and ordinary deletion. Explicit deletion with `overwrite: true` can reset the slot.

### Requirement: Cloud conflicts and recovery

The system SHALL synchronize account-bound records using compare-and-swap. Show explicit conflict choices, recheck revision before writing and retain recovery history when combining guest and signed-in progress. The system SHALL keep migrations and diagnostic previews side-effect-free until committed.

#### Scenario: Cloud conflicts and recovery

- **WHEN** a test will race two cloud writes at the same revision
- **THEN** One wins. If the record changes while a conflict chooser is open, request a fresh choice. Complete conflict resolution using a controller.

### Requirement: Saves without registration

Every way to run a game SHALL give it the `Saves` service without the game adding a plugin, on the platform's storage. Whoever runs the game MAY give another `saves` plugin in its place before the game is configured; the editor's play mode gives the sandboxed one, so that open documents rewind with the sandbox storage. A `saves` plugin that the game adds itself stands in for either.

#### Scenario: A game that adds nothing

- **WHEN** a game whose `configure` adds no saves plugin is run, also one that does not pass its options on to `createApp`
- **THEN** `app.get(Saves).device` is the store of the device profile

#### Scenario: Played in the editor

- **WHEN** the same game is run with the sandboxed saves plugin among the default plugins
- **THEN** the `Saves` service of the app is the sandboxed one

### Requirement: Capacity failures leave profiles writable

The store SHALL reject an oversized value with `TOO_LARGE` and preserve history. It SHALL reject an exhausted total quota with `FULL` when eligible history cannot free enough room. Repeated failed batches SHALL leave an otherwise affordable update to a saved slot possible after reopening.

#### Scenario: A batch exceeds a declared single-value limit

- **WHEN** the encoded directory or any payload chunk exceeds the limit reported by platform storage
- **THEN** the store rejects the batch before mutating storage, including either directory copy and the profile list

#### Scenario: A host reports limits only during writes

- **WHEN** the host rejects a batch before the directory commits, including on a first save or with a single readable mirrored copy
- **THEN** the next smaller save can use the available space and rejected batches do not accumulate unused reservations

#### Scenario: Reservations remain from an earlier build

- **WHEN** old empty reservations occupy space needed by a valid update
- **THEN** the store reuses that space while protecting deletion markers, salvage evidence and existing payloads

#### Scenario: A competing writer commits while a save is being prepared

- **WHEN** one store waits for a signature and another completes a write to the same profile
- **THEN** resuming the first save reports `CONFLICT` and cancelling it preserves the other store's committed state

### Requirement: Profile deletion covers interrupted payloads

Platform storage MAY provide a snapshot of its keys. The store SHALL use key enumeration for profile cleanup only where available and SHALL retain enough information for cleanup on hosts that provide only read, write and removal.

#### Scenario: A new slot was interrupted before directory publication

- **WHEN** the player deletes the profile after interruption
- **THEN** deletion removes the profile's committed and unfinished payload chunks and preserves other profiles and unrelated storage keys

#### Scenario: Profile deletion stops partway through a multi-chunk payload

- **WHEN** the directory has been cleared, deletion stops while removing chunks and the player saves a shorter value to the same slot after reopening
- **THEN** exporting and importing that save and rebuilding the directory both recover the shorter value, regardless of the host's key order

#### Scenario: A second store commits during key enumeration

- **WHEN** an unlocked store lists keys for deletion and another store commits to the profile before enumeration returns
- **THEN** deletion reports `CONFLICT` and preserves the other store's commit

### Requirement: Versioned scene compatibility for World saves

A World save SHALL carry its simulation scene identities in a versioned image. Before installing the image, restoration SHALL reject unavailable or incompatible referenced scenes with `WORLD_LAYOUT` and identify the conflicting target. A failed check SHALL preserve the live World, pending work, restore count, scene lifetimes and saved record. A missing legacy identity SHALL require verified provenance for migration.

#### Scenario: Insert a part before a saved part

- **WHEN** the saved layout contained `locker` and `wall`, the wall was destroyed, and the destination inserts `alley` before `locker` in the same file
- **THEN** restoration reports the file and incompatible simulation revision before any observer runs and the current game can continue

#### Scenario: Missing deferred content

- **WHEN** a referenced layout from a deferred package is unavailable at restore time
- **THEN** restoration identifies the missing layout and the same save can be retried after the matching package is provided

#### Scenario: Replay through a compatible visual update

- **WHEN** a saved World is opened with the same simulation, different presentation content and a different preload order
- **THEN** saved parts resolve to their original identities and at least 120 subsequent fixed steps, including a scene switch, produce matching state hashes

#### Scenario: Preserve the format boundary

- **WHEN** a v2 scene image has no independently verified source revision or a previous release encounters a newer save kind
- **THEN** the new reader refuses to guess the old layout, the older reader reports the newer kind and each retains the original record

#### Scenario: Read an existing scene-free save

- **WHEN** a World without scene support receives a scene-free v2 image with a matching layout
- **THEN** the game can still restore that image without supplying scene identities
