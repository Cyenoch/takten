# Spec Delta

## ADDED Requirements

### Requirement: Edit layered visual effects

An author SHALL be able to create, open, edit and save a composition from the content browser in the existing particle workspace. Timing, repetition, source bindings and visual curves SHALL be editable on a shared timeline and inspector. Each committed gesture SHALL be a single revision-checked operation in project history.

#### Scenario: Retime and reuse a layer

- **WHEN** an author duplicates a ring, moves its start, changes a reveal key, undoes the key change and reopens the saved asset
- **THEN** the copy has an independent identity and the new start, the key has its prior value and both layers reference the same source

#### Scenario: Concurrent edit during a drag

- **WHEN** another client commits an edit to the active layer during a drag or the author cancels the gesture
- **THEN** the editor discards the provisional value, shows the current accepted revision and adds no history entry for that gesture

### Requirement: Inspect a repeatable composition preview

The editor SHALL provide silent playback, pause, stepping, scrubbing, a locked seed, temporary mute and solo, quality selection and per-layer cost diagnostics. A spatial preview SHALL support an independent camera. Preview controls SHALL leave project history and game state untouched.

#### Scenario: Inspect one layer and return

- **WHEN** an author stops on a frame, solos the shards, changes preview quality, restores the original settings and compares with an isolated game play at the same time and seed
- **THEN** both display the same composition, the panel identifies any budget reductions and only deliberate content edits appear in history

#### Scenario: A preview is superseded

- **WHEN** an author rapidly seeks twice, changes the asset and closes the panel while a rebuild is pending
- **THEN** only the latest requested sample can replace the displayed picture, pending state identifies the actual displayed time and closing releases the preview and its jobs
