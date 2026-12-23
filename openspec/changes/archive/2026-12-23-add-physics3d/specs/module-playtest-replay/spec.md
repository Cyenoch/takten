# Spec Delta

## ADDED Requirements

### Requirement: Physical history at a selected step

Playback, save loading, paused inspection and compatible system reloads SHALL restore the physical scene for the selected boundary. Reading it SHALL neither step the game nor replay side effects. A solver or geometry identity change SHALL invalidate incompatible live state before resuming.

#### Scenario: Seek onto a checkpoint

- **WHEN** a user seeks directly to a checkpoint where a crate presses a plate and a motor holds a gate, immediately queries contacts and then resumes
- **THEN** zero simulation steps are needed to inspect the checkpoint, the plate is active, the motor resumes under load and no duplicate entry event fires

#### Scenario: Change code while paused

- **WHEN** a compatible gameplay system is replaced during a paused contact
- **THEN** the selected tick and immediate query results agree with the pre-reload state and one forward step consumes each pending request once
- **AND** replacing the solver format or geometry requires the existing incompatible-reload path

#### Scenario: Damaged initial physics state

- **WHEN** a saved World or a recording's initial checkpoint matches the game layout and container length but carries an invalid solver image
- **THEN** import identifies the damaged state before replacing the active game, and its previous contacts, inputs and next step remain usable

### Requirement: Recorded physics changes

Gameplay actions derived from visual selection and permitted paused physics edits SHALL use recorded simulation inputs or existing edit boundaries. Preview and cancellation SHALL have no simulation effects. Accepted changes SHALL wake affected bodies and invalidate stale support when the change commits.

#### Scenario: Move a sleeping body's support

- **WHEN** a paused edit removes support from under a sleeping crate, the game advances once, then replays headlessly through the edit
- **THEN** both runs wake the crate at the same boundary, it falls, the old pair ends once, and subsequent poses and hashes agree

#### Scenario: Camera-derived impulse

- **WHEN** a recorded run applies an impulse selected from the rendered view and replays without graphics
- **THEN** the same body lifetime receives the same impulse once at the recorded step independent of device input or animation sampling

### Requirement: Rollback and authoritative rooms

Corrected and late-joining simulations SHALL reproduce confirmed per-step hashes and ordered physical events for the same inputs. Predicted effects SHALL obey existing confirmation rules. Physics SHALL respect room step boundaries, including a freeze that occurs during a multi-step frame.

#### Scenario: Late input during contact

- **WHEN** delayed input changes a character's path during a pressure-plate contact, a peer rewinds and a spectator joins mid-motion
- **THEN** all confirmed histories from the shared boundary match an uninterrupted run, including sensor exits and hinge motion, and each confirmed presentation effect plays at most once

#### Scenario: A room finishes on the first available step

- **WHEN** a host schedules several steps and the first step finishes the round
- **THEN** the frozen room executes no remaining physics steps, retains that boundary's contacts and accepts no further movement until the room advances again
