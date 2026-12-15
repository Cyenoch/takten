## ADDED Requirements

### Requirement: Bus playback rates for voices

The mixer SHALL apply a bus's playback multiplier and optional app time scale to the voices routed through it. Existing and newly started voices SHALL use the current rate, composing with their authored pitch. On hosts without voice pitch support, they SHALL continue at the host's ordinary playback rate.

#### Scenario: Slow motion recovery

- **GIVEN** a looping voice and a new sound routed through a bus that follows app time scale
- **WHEN** a slow-motion request eases back to normal
- **THEN** both voices use their bus's time-scale-adjusted rates and voices outside the bus retain their authored pitch.

#### Scenario: Changing rate on a trimmed voice

- **GIVEN** a trimmed voice playing a fixed span of a file
- **WHEN** its playback rate changes
- **THEN** its end fade follows the span's new playback end and the voice's volume automation continues.

### Requirement: Positioned presentation playback

The presentation mixer SHALL offer playback at world coordinates using the active spatial listener selection and distance falloff. A sound outside every listener's hearing range SHALL take no voice. If no listener has been available, playback SHALL be centered at the requested volume.

#### Scenario: Split-screen presentation listeners

- **GIVEN** the mixer listens to presentation listeners in different viewports
- **WHEN** a presentation callback plays a sound within range of the listener on the right
- **THEN** its volume and pan follow that listener and the selected viewport mixing mode.
