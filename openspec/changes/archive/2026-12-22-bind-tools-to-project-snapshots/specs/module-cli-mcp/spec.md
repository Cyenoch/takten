# Spec Delta

## ADDED Requirements

### Requirement: Explicit project revision for interactive work

An attached interactive tool SHALL default to the authenticated session's accepted documents and identify the selected source and revision on reads, spatial queries, edit previews, checks, runs and captures. Tools SHALL support explicit saved input. Offline invocations SHALL resolve saved input by default. A requested session or revision that cannot be read SHALL fail explicitly.

#### Scenario: Read and run an unsaved position

- **GIVEN** the saved X is 0 and an Editor command sets it to 128 without saving
- **WHEN** an attached agent reads, queries, checks, runs five fixed steps and captures the stationary object
- **THEN** all results identify the same session input and show the value or outcome for 128, disk stays at 0, and explicit disk execution agrees with the earlier saved run.
- **AND** after saving, the same seed and launch on disk reproduce the prior session run's hashes.

#### Scenario: Lose a selected session

- **WHEN** a requested session closes, a different project responds or an old revision is unavailable
- **THEN** the operation reports the specific selection problem without running on another input.

### Requirement: Conditional edit and preview against one authority

Preflight SHALL evaluate the exact batch on one revision with the same command decoders, permissions and file-operation restrictions as commit. A preview SHALL supply the revision required to apply it. An intervening change SHALL invalidate the conditional write. Identical retries of a committed operation SHALL return its original receipt within the documented deduplication scope.

#### Scenario: A second client changes a previewed prefab

- **WHEN** an agent previews an edit, the Editor changes the prefab, and the agent submits its earlier plan
- **THEN** commit reports a conflict and the current revision, preserves the Editor change and creates no extra undo entry.

#### Scenario: Retry after losing a successful reply

- **WHEN** a client repeats a committed request with its original key and base revision, then reuses that key for a different batch
- **THEN** the repeat reports the original commit once, the altered request conflicts, and history contains one entry.

#### Scenario: Preview an exclusive operation

- **WHEN** a batch mixes a disk-exclusive asset move with ordinary writes that cannot share its transaction
- **THEN** preview and commit both identify the offending operation and leave disk, documents and undo untouched.
