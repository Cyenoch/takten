# Spec Delta — F1–F2 · REQ-027, REQ-028

## MODIFIED Requirements

### Requirement: Recordable spatial interaction

A pick SHALL be presentation input. A gameplay action derived from it SHALL enter simulation as a validated, recorded step input with stable game identity or world coordinates. Configured spatial pointer samples SHALL travel with their seat's action bytes. Replay SHALL consume inputs at their original boundary independently of renderer availability. Inspection and scrubbing SHALL obey existing live-input suspension.

#### Scenario: Pick during live play

- **WHEN** a hit is converted to a game command for the next eligible step and the recording is replayed headlessly
- **THEN** the same command executes once at that step, clears before the step hash and produces the same state sequence without another pick

#### Scenario: Pick crosses a seek

- **WHEN** a GPU result from live play arrives after a seek or a switch to read-only history
- **THEN** it cannot enqueue a command into the inspected state or a later live session

#### Scenario: Replay a split-screen shot

- **WHEN** a 900-step two-seat recording includes impulses, missed plane hits and a held portrait, then replays headlessly and after seat reassembly and rollback
- **THEN** inspectors and gameplay observe matching tagged samples and per-step hashes at every original boundary without a camera query or device input

#### Scenario: Restore an incompatible input history

- **WHEN** a replay, checkpoint, room or tool supplies the wrong spatial mode, canonical plane or layout version
- **THEN** the consumer identifies expected and received layouts and the need for a matching recording before replacing current state

#### Scenario: Suspend a pending pointer

- **WHEN** live capture is suspended for scrub, a stale sample arrives and the run returns to live play
- **THEN** the history stays read-only, injected valid action bytes flow through the normal capture boundary and the first live sample uses only the current published view
