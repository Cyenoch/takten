# Spec Delta

## ADDED Requirements

### Requirement: Finite visual effect playback

A game SHALL be able to play a prepared composition with a placement, seed and a real or scaled clock. Each copy SHALL display from its start inclusive to its end exclusive. Completion, cancellation and teardown SHALL remove all owned output and pending starts. A seek of the game recording SHALL discard transient plays while an explicit single step advances them by one step.

#### Scenario: Cross a whole layer during a long frame

- **WHEN** one frame moves from 0.05 to 0.35 seconds across a flash at [0.10, 0.15) and dust at [0.20, 0.80)
- **THEN** the flash has expired, the dust shows its 0.15-second state and the first subsequent frame advances from that state

#### Scenario: Freeze and cancel concurrent instances

- **WHEN** the scaled clock stops, a real-time instance continues and the game cancels the scaled instance twice before its next layer
- **THEN** the scaled instance holds until cancelled, all its output disappears, its pending layer never appears and the other instance completes normally

#### Scenario: Editor step and recording seek

- **WHEN** a paused game steps once, then jumps to a different point in the recording
- **THEN** both clocks advance by the single step only once and the jump clears old transient effects including delayed layers

### Requirement: Repeatable effect sampling

With identical content, placement, overrides, seed and admission, a composition SHALL reproduce the same sample at the same local time across display rates, silent seeks and layer isolation. Playback SHALL consume no simulation randomness or state. A replayed simulation trigger SHALL respect the game's existing event identity and rollback window.

#### Scenario: Seek to the same history-dependent pose

- **WHEN** an author plays through a trail and a death child, seeks back across their start and returns to the same time after muting another layer
- **THEN** the visible layer reproduces its particles, trails and children, the earlier sample contains no future residue and the preview emits no external callbacks, audio or game events

#### Scenario: A corrected step and two legitimate occurrences

- **WHEN** two same-key occurrences in one step start two effects and a rollback replays that step
- **THEN** the corrected run presents each original occurrence once and matches the simulation hashes and event stream of a run with visual playback disabled
