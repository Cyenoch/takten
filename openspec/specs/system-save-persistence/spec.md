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
