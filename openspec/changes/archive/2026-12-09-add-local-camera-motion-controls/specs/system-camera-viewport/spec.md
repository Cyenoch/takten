## ADDED Requirements

### Requirement: Local camera motion controls

The system SHALL support raising shake trauma to a minimum and a per-camera trauma cap. Additive requests SHALL remain the default. The system SHALL allow local follow, framing and shake recovery to use either scaled or real time per camera. Scaled time SHALL be the default.

#### Scenario: Frequent shake on a shared view

- **GIVEN** a camera with a trauma cap
- **WHEN** several minimum-trauma requests target that camera
- **THEN** the greatest requested minimum applies subject to the cap, and the requests do not stack.

#### Scenario: Local motion during a simulation hold

- **GIVEN** two cameras with pending local follow and kick motion using different clocks
- **WHEN** the simulation clock is held
- **THEN** the real-time camera advances while the scaled camera remains still.
