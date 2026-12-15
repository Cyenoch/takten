## ADDED Requirements

### Requirement: Presentation sprite sequence playback

The sprite plugin SHALL advance a `SpriteAnimation` in the presentation world using elapsed scaled frame time. An editor single-step SHALL advance it by one simulation step. The associated sprite SHALL show the sampled texture in the current frame. A non-looping sequence SHALL stop on its final frame.

#### Scenario: Slowing a presentation sequence

- **GIVEN** a non-looping sprite sequence in the presentation world
- **WHEN** simulation time is held and then released
- **THEN** the sprite keeps its frame during the hold, resumes from that frame, and finishes on its final texture.
