## MODIFIED Requirements

### Requirement: First-phase input capture ordering and recorded one-shot commands

The recorder SHALL preserve edits to declared inputs between steps and capture sampled bytes in `REPLAY_CAPTURE_PHASE` (`"first"`) after `beforeStep` and before gameplay. Replay SHALL restore edits before preparing the completed tick and supply sampled bytes before enabled step hooks. The package SHALL expose both phase constants and `defineRecordedCommand` to clear one-shot commands in `REPLAY_CLEAR_PHASE` (`"last"`) before hashing.

#### Scenario: One-shot recorded command round-trips across record and replay

- **GIVEN** an App with a `defineRecordedCommand` plugin, a system that reads the command in `"update"`, and a recorder
- **WHEN** a one-shot command is written before a step (including step 0 or mid-run), recorded, and replayed on a fresh App with `ReplayPlayer`
- **THEN** the recorder captures the command in `"first"`, the command takes effect once and is cleared to zero in `"last"`, and `ReplayPlayer` reproduces every step hash with zero divergence.

#### Scenario: A contact reads a recorded input

- **WHEN** a game changes a contact target between steps, in a live input hook or at both times and reads the previous pose's socket in `preUpdate`
- **THEN** binary and JSON playback, seeking and history replay observe the same target during preparation, the same sampled bytes in step hooks and the same socket and step hashes as live play
- **AND** hot reload applies both inputs at the same points even when a layout change requires replay from step zero
