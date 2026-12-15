## ADDED Requirements

### Requirement: Scripted headless sync tests

The CLI SHALL accept a trusted project-local input script with `run --synctest`. The verifier SHALL invoke its synchronous input callback before every original and replayed step. The script SHALL share the game bundle's resource definitions.

#### Scenario: Verify a scripted simulation

- **GIVEN** a script that changes a game action at a fixed step
- **WHEN** the same project runs a plain sync test and a scripted sync test
- **THEN** the scripted run reaches a different final hash and re-running its steps produces no divergence.

### Requirement: Render audit frame ranges

The render audit SHALL capture a diagnostic for each requested step in a contiguous headless frame range and check budgets against every sample.

#### Scenario: A budget violation within the requested range

- **GIVEN** a project that submits additional draws on one step
- **WHEN** the render audit captures a range containing that step
- **THEN** the report identifies the failing sample and the command exits with a failure status.
