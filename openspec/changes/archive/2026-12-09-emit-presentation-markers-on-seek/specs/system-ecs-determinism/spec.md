## MODIFIED Requirements

### Requirement: Presentation animation playback

The animation runtime SHALL play clips and state machines in the presentation World on real or scaled frame time. Seeking SHALL sample the requested pose. An opted-in forward seek SHALL deliver crossed markers in order after posing. Default, backward, and simulation seeks MUST be silent. Playback SHALL invoke presentation callbacks in crossing order. Presentation animation MUST NOT dispatch simulation events or mutate the simulation World.

#### Scenario: Advance independent presentation clocks and seek

- **GIVEN** a player and a state machine on presentation entities with clips loaded and game time paused
- **WHEN** the app advances a frame and a game callback seeks one clip to a supplied time
- **THEN** the real-time animator advances and the scaled-time animator holds, and seeking shows the requested pose without firing crossed markers.

#### Scenario: Play over visual markers

- **GIVEN** a presentation clip with multiple named markers and simulation event keys
- **WHEN** frame advancement crosses the keys
- **THEN** the named markers reach presentation callbacks in order and no ECS events are sent by that playback.

#### Scenario: Seek forward with marker delivery enabled

- **GIVEN** a paused presentation player and an externally advanced playhead
- **WHEN** code seeks forward with marker delivery enabled and the App draws a frame
- **THEN** markers on the player and its sub-clips arrive in parent timeline order after posing, using the interval from the first seek's origin to the final seek's destination in that frame.
- **AND** zero-length and backward intervals deliver no markers, and seeking past a looping clip's end stops at its end without wrapping.
