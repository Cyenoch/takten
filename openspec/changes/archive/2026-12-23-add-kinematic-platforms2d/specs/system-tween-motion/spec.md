## ADDED Requirements

### Requirement: Fixed-step platform samples

A simulation path or clip bound to a 2D platform SHALL supply its next pose before character motion and physics. Sampling SHALL advance each clock once, preserve marker order, respect waits and local freezes, and keep subsequent visual evaluation from moving the platform a second time.

#### Scenario: Restore during a wait

- **WHEN** a path crosses three markers, stops at the last, is restored mid-wait and departs in reverse
- **THEN** the uninterrupted and restored runs have identical marker order, departure step, contact events and suffix hashes

#### Scenario: Clip-driven deck

- **WHEN** a simulation clip moves a target below a rotated parent while another view samples its visuals and the clip freezes for two steps
- **THEN** the world-space target reaches physics on the intended step, the two frozen steps impart zero velocity and repeated drawing issues no movement or extra cue

#### Scenario: A visual-only producer

- **WHEN** an author binds a presentation-only clip to a physical deck
- **THEN** validation identifies the driver and platform before playback
