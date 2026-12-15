## ADDED Requirements

### Requirement: Presentation animation playback

The animation runtime SHALL play authored clip players and state machines in the presentation World using the selected real or scaled frame delta. Seeking SHALL place the player or machine at the supplied clip time without delivering cues. During playback, named markers SHALL invoke presentation callbacks in crossing order. Presentation animation MUST NOT dispatch simulation events or mutate the simulation World.

#### Scenario: Advance independent presentation clocks and seek

- **GIVEN** a player and a state machine on presentation entities with clips loaded and game time paused
- **WHEN** the app advances a frame and a game callback seeks one clip to a supplied time
- **THEN** the real-time animator advances and the scaled-time animator holds, and seeking shows the requested pose without firing crossed markers.

#### Scenario: Play over visual markers

- **GIVEN** a presentation clip with multiple named markers and simulation event keys
- **WHEN** frame advancement crosses the keys
- **THEN** the named markers reach presentation callbacks in order and no ECS events are sent by that playback.
