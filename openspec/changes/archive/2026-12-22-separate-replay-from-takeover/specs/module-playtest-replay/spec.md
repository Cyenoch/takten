# Spec Delta

## MODIFIED Requirements

### Requirement: The last frame and replay divergence

The system SHALL restore the exact captured paused state when returning to the original last frame. Unedited playback SHALL report the first mismatching step on every affected frame. Playing an earlier frame SHALL preserve all recorded steps. Continuing live from a divergent view SHALL require an explicit return to a captured live tail and service synchronization. Without that tail the system SHALL block live return and takeover from the unverified frame.

#### Scenario: Returning to the last frame

- **WHEN** state was changed outside of the steps at step 50, the run is paused at step 80, scrubbed to 30 and back to 80
- **THEN** the state hash equals the one the run was paused on.

#### Scenario: Resuming on a diverged frame

- **WHEN** the same run is scrubbed to step 70 and the user explicitly chooses to return to live play
- **THEN** the service sandbox follows to 80 before live execution continues, the timeline still ends at 80 at handoff and the earlier mismatch remains available.

#### Scenario: An imported run has no saved live tail

- **WHEN** playback diverges on an imported frame and a user requests live control there
- **THEN** the first mismatch remains visible, the session offers inspection and navigation to trusted states, and neither a fabricated tail nor a writable divergent attempt is created.

## ADDED Requirements

### Requirement: Continuous non-destructive history playback

Live play SHALL record fixed steps automatically. Starting playback in history SHALL consume recorded inputs only, at the chosen presentation speed, and pause at the recorded end. Seeking or stepping within history SHALL clamp to the retained range. Only a live paused session SHALL advance by new live steps through ordinary step controls.

#### Scenario: Replay a suffix twice

- **WHEN** a user records 153 steps, seeks to 49, starts playback, changes speed, pauses, seeks back to 49 and plays to the end
- **THEN** both passes through matching positions reproduce their recorded hashes, no live input is sampled, all 153 steps remain available and playback rests at 153.

#### Scenario: Step across an endpoint

- **WHEN** history is at 149 of 153 and a user steps forward ten, then one more
- **THEN** the cursor and end both remain 153 with no queued live steps, and replay from the end begins at the first retained step.

#### Scenario: Pause a live recording

- **WHEN** live play pauses without opening history and the user requests a single step
- **THEN** one new live input is sampled and recorded, and the session remains paused.

### Requirement: Explicit takeover and reversible experiments

Taking control from a verified historical position SHALL start one separate attempt at that boundary, retaining the source inputs, checkpoints, sandbox state and original cursor. An explicit sandbox edit SHALL identify its scope and use an attempt. Returning to the original SHALL restore its own state and history. Replacing an attempt with pending work SHALL require an explicit disposition.

#### Scenario: Try a different action and return

- **WHEN** a user takes over at 49 of 153, plays five different steps and returns to the original
- **THEN** the attempt has its own suffix through 54, the original reopens at 49 with all 153 steps, and its original tail, saved values and state hash are recoverable.

#### Scenario: Change an initial value or one step

- **WHEN** an author accepts an initial-value experiment or a step-40 override on history
- **THEN** the initial edit recomputes the attempt from the start, a step edit preserves earlier checkpoints, and the source recording and project files remain intact in both cases.
- **AND** only selected eligible initial changes can be promoted through an undoable authoring command.

#### Scenario: Leave with pending work

- **WHEN** a user starts a second attempt, returns, restarts, stops or requests a replacement run with unpromoted edits
- **THEN** cancelling keeps the active run, cursor and edits, a failed promotion leaves them recoverable, and an explicit discard affects only the chosen pending work.

### Requirement: Session permissions during playback

All action routes SHALL enforce the same playback permissions. Seeking, waiting for services, fault recovery, divergence, remote observation, rollback multiplayer and detached live services SHALL constrain the same actions in commands, shortcuts and the view. Historical playback SHALL NOT issue live external writes.

#### Scenario: Respect authority and recovery

- **WHEN** a user requests local takeover, writeback or a live service write while observing a remote room or a synchronized multiplayer timeline
- **THEN** the action is refused with its reason, the original network authority is preserved and available read-only navigation and remote catch-up still work.

#### Scenario: Recover from a failed step

- **WHEN** a step fails or service sync is pending and the user requests control
- **THEN** execution cannot advance from a partial state, scrubbing to a valid earlier position remains possible and takeover requires a verified synchronized boundary.
