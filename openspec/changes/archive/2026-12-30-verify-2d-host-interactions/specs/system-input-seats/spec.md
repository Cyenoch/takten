# Spec Delta

## ADDED Requirements

### Requirement: Interrupted multi-touch across host changes

A layout or lifecycle interruption SHALL preserve or explicitly cancel each active contact under its original owner. Resume and device switches SHALL keep menu and gameplay input isolated.

#### Scenario: Suspend during two gestures

- **WHEN** one finger steers, another presses a modal action and the host backgrounds before release
- **THEN** held movement clears, late releases trigger no action, audio resumes once when permitted and the next deliberate input reaches only the focused owner

#### Scenario: Release without an intervening move

- **WHEN** a touch or mouse press ends outside the target's drag tolerance without a move event
- **THEN** the control releases the held input exactly once and skips activation
