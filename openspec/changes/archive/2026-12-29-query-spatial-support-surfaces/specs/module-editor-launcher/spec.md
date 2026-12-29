## ADDED Requirements

### Requirement: Spatial support preview

An editor project SHALL be able to register a support rule for authored spatial objects through the viewport extension API. The rule SHALL derive preview contacts from the current document, live transforms and unsaved source data using the runtime attachment calculation. Selection and handles SHALL follow the resulting display pose while the Inspector and history retain authored coordinates.

#### Scenario: Sculpt under one branch

- **WHEN** a user sculpts under one anchored prop and leaves another outside the edited region
- **THEN** the near prop and its displayed children follow the live support as a unit and the remote prop retains its result
- **AND** cancellation or undo restores the prior placement without a second history entry

#### Scenario: Edit, play and reconstruct

- **WHEN** a user moves a common ancestor, enters Play with unsaved edits, exits and switches documents
- **THEN** the visible support for the same input agrees between Edit and Play and the next document uses its own attachment plan
- **AND** a late-loading visual uses its current support when it appears
