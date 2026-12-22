# Spec Delta

## ADDED Requirements

### Requirement: Settle seek intents in input order

Every relative step, including multi-step actions, SHALL use the latest requested absolute position after settlement. A newer absolute request SHALL supersede pending movement toward an older one. A completed jump SHALL publish the actual destination and signed movement from the pre-jump cursor exactly once to the synchronized session. Intermediate restore positions SHALL NOT become the basis of a user action.

#### Scenario: First rewind lands directly on the first step

- **GIVEN** a fresh run at step 10 with a service sandbox
- **WHEN** the first seek goes directly to 0
- **THEN** the synchronized jump reports 0 with delta -10 and a newer epoch, and after acknowledgement one forward step reaches 1.
- **AND** for a retained range beginning at 40 a first jump from 50 to 40 has the same delta and does not require step 0.

#### Scenario: Relative commands arrive during a sliced seek

- **WHEN** a run at 153 is sent to 8 and a backward step arrives before settlement
- **THEN** the final step is 7, and separate runs with a forward step, ten forward or ten backward end at 9, 18 or the lower bound 0 respectively.

#### Scenario: A drag is superseded

- **WHEN** a long restore towards 80 is superseded by a drag to 12 and released
- **THEN** panels and service synchronization settle at 12, the total movement uses the pre-drag cursor, and a delayed completion for 80 cannot publish or advance the session.

### Requirement: Recover service synchronization without reusing stale epochs

A service restore SHALL be scoped to its run and a strictly increasing request epoch. Same-target requests in flight SHALL coalesce. A retry after failure SHALL use a fresh epoch, even for the same step. Only the current acknowledgement SHALL unlock waiting actions. Closing or replacing a run SHALL cancel queued work and ignore late results.

#### Scenario: Wait, refuse and explicitly retry

- **WHEN** a jump is waiting, a step is requested twice, and the service refuses or times out
- **THEN** there is one in-flight restore, no live step or gameplay frame runs, the reason is visible and queued advances are cleared.
- **AND** a subsequent single step requests synchronization again and advances exactly once after the new response.

#### Scenario: Reject stale service replies

- **WHEN** a delayed response or a duplicate epoch arrives after a later seek or disposal
- **THEN** the server rejects stale epochs, the previous response cannot unlock the current run, and the current valid response still settles it.

### Requirement: Reversible live input suspension

Playback and temporary trajectory sampling SHALL suspend the applicable live samplers and restore each participating App's exact previous enabled set on exit, failure or disposal. Nested users SHALL keep samplers suspended until the last owner exits. Absent default hooks SHALL be safe. Missing explicitly requested hooks SHALL fail without leaving a partial suspension.

#### Scenario: Scene changes after a rewind

- **WHEN** a game with input and scene samplers replays a recorded transition, returns to live control and requests another scene
- **THEN** the recorded transition occurs exactly once, the live request completes on the next fixed step and live controls respond.

#### Scenario: Temporary or failed sampling

- **WHEN** a baseline preview succeeds, fails or is cancelled inside playback, including a reference App with an initially disabled sampler
- **THEN** no live sampler runs during playback, and each original enabled set is restored exactly when its final owner exits.

#### Scenario: Minimal game and setup error

- **WHEN** a game missing one or both default samplers rewinds and continues, then a caller requests an explicit list containing a missing hook
- **THEN** normal return succeeds, the explicit request reports the missing name, and previously active samplers still work.
