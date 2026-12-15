## ADDED Requirements

### Requirement: Real-time particle bursts and ground contact

The particle service SHALL allow presentation code to play non-looping effects that age in real seconds and share the presentation particle budget. Lifted bursts SHALL draw above the ground and report the first ground contact of each living particle at its world position, once even when the particle bounces. The service SHALL keep bursts and contact callbacks outside simulation state.

#### Scenario: Burst during a pause

- **GIVEN** the game is held at zero time scale
- **WHEN** presentation code requests a burst
- **THEN** the effect emits, moves and expires while simulation time stays still.

#### Scenario: Lifted particle lands

- **GIVEN** a particle launched upward with vertical gravity and bounce
- **WHEN** it reaches the ground on its return
- **THEN** the callback reports the world position of the first ground contact and does not repeat on a subsequent bounce.
