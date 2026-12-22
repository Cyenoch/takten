# Spec Delta

## ADDED Requirements

### Requirement: Portable reproduction of the selected run

A versioned reproduction SHALL identify the selected original or attempt, launch intent and effective target, parameters, content, code, layout, platform, simulation rate, seed, input layout, retained range, cursor and applicable edits. It SHALL include the evidence required to verify that run or explicitly report missing evidence. Normal startup SHALL remain distinguishable from direct entry into the same layout.

#### Scenario: Reopen a title-screen recording

- **WHEN** a normal Lampwright launch is recorded for 71 steps, paused on 66, exported and opened on matching inputs
- **THEN** the Editor shows the title at 66 with the remaining five steps available, and verification through 71 agrees with the original.
- **AND** repeating the flow with an explicit cellar launch reproduces the room instead.

#### Scenario: Export unsaved content

- **WHEN** a recording refers to a project revision with unpublished edits and only the earlier disk build is available
- **THEN** import identifies the unavailable input revision before playback and can proceed faithfully when equivalent content and code become available under a different session identity.

### Requirement: Reconstruct edits once at their recorded boundaries

Reconstruction SHALL restore a complete starting state, apply initial entity operations and field changes in dependency order, consume recorded inputs and apply between-step sandbox changes and step overrides at their recorded positions. Stable entity references SHALL distinguish lifetimes and nested occurrences. Verification SHALL compare against the exported effective run, including intentionally changed values.

#### Scenario: Reopen a modified run

- **GIVEN** an attempt deletes an entity, adds a parent and child, sets an initial X from 10 to 321 and overrides another field at step 12
- **WHEN** the exported attempt is replayed and seeks to 0, 11, 12 and the last step
- **THEN** the new hierarchy appears once, the deletion persists, X starts at 321, the override first appears at 12 and every verified boundary matches the attempted run.
- **AND** the original recording still reproduces its own values.

#### Scenario: Retain sandbox writes and isolate services

- **WHEN** a game writes between steps 20 and 21 and a later step depends on an external result
- **THEN** the earlier state lacks that write, replay at 20 includes it under the existing sandbox precedence rules, and the recorded result is used without contacting a live service.
- **AND** unavailable required evidence yields an incomplete result at the affected boundary.

#### Scenario: Reject an ambiguous patch

- **WHEN** a patch names a missing or reused entity lifetime, a forbidden field, or a parent cycle
- **THEN** the failure identifies the operation, target and boundary, without applying a partial patch or reporting equality.

### Requirement: Bounded and truthful reproduction files

Export and import SHALL enforce documented byte and decoded resource limits. A shortened recording SHALL identify its retained interval, preserve the cursor and start from a complete matching checkpoint. The system SHALL redact sensitive diagnostics and refuse or label incomplete any artifact whose required state cannot be safely represented.

#### Scenario: Trim a long edited recording

- **WHEN** a small budget requires a recording with edits on both sides of step 40 to start at a retained checkpoint at 40
- **THEN** restoring 40 applies earlier effects exactly once, later edits replay once, and seeking before 40 reports the available bounds.
- **AND** if even the smallest complete representation exceeds the budget the exporter reports the limit and emits no oversized success.

#### Scenario: Read old or damaged input

- **WHEN** a version 1 bundle, an unknown version, a contradictory step count, malformed data or an excessive decoded allocation is supplied
- **THEN** a supported legacy bundle uses its recoverable intent and operations with explicit verification coverage, and invalid or unsupported input fails before activation with a contextual reason.

#### Scenario: Protect diagnostics and simulation evidence

- **WHEN** logs, network records or required state contain protected values
- **THEN** diagnostics omit secrets and local machine paths, and sanitizing required evidence cannot produce a verified result for an altered run.

### Requirement: Transactional import of a reproduction

All Editor import routes SHALL validate and prepare a candidate in isolation, honor the same pending-edit decision as other run replacements and activate only a prepared candidate. Cancellation, preparation failure or a stale completion SHALL preserve the active session. A successful replacement SHALL release the old resources exactly once.

#### Scenario: Import from the command palette during play

- **WHEN** a user imports while a run has pending edits and cancels, the candidate fails, or promotion fails
- **THEN** the prior cursor, original, attempt and pending edits remain usable and candidate resources are released.

#### Scenario: Complete a guarded import

- **WHEN** a user resolves pending edits and accepts a valid candidate
- **THEN** the new run opens paused at its recorded cursor, the old run is released once, and an older asynchronous import cannot replace the new one.
