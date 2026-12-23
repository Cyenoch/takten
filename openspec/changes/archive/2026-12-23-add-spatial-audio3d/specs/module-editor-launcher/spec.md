## ADDED Requirements

### Requirement: Inspect the spatial mix

A selected source SHALL expose the chosen listener and World, distance, pan, attenuation, obstruction result and sample age, voice disposition and effective device capabilities. A tool audition SHALL use the current mix policy and end with the audition session. Scrubbing SHALL be silent.

#### Scenario: Compare a blocked and virtualized sound

- **WHEN** an author inspects a closed gate, auditions the source, moves it beyond hearing range and scrubs across a prior event
- **THEN** the tool distinguishes obstruction from lack of a voice and pending measurement, the audition releases its voice and no gameplay cue or state mutation occurs
