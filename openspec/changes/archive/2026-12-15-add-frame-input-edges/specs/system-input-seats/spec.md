## ADDED Requirements

### Requirement: Button edges between frames

The system SHALL tell presentation code whether a button action is down, went down or went up since the frame before, also while no simulation step runs. These edges SHALL NOT change what steps read or what is recorded.

#### Scenario: A held game hears a button

- **WHEN** the game holds its time and a gamepad button bound to an action is pressed for two frames and released
- **THEN** the action went down in the first frame only, is down in both, went up in the frame after, and no step has run
