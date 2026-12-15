## ADDED Requirements

### Requirement: Seat-owned overlay focus

The system SHALL allow a focus channel to open a scope for an overlay node outside the channel's base subtree. The active overlay SHALL use the channel's keyboard, controller and pointer routing. Closing the active overlay SHALL restore that seat's previous focus while other seats remain interactive.

#### Scenario: Dismiss a seat overlay

- **GIVEN** two active seats and a portaled overlay open for the first seat
- **WHEN** the second seat navigates and the first seat dismisses its overlay with Back
- **THEN** the second seat's navigation is applied and the first seat resumes at its prior focus.
