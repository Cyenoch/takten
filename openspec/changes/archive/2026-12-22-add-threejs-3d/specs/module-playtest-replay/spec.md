# Spec Delta

## ADDED Requirements

### Requirement: Spatial playback at a selected step

Simulation-driven 3D poses SHALL derive from the selected step, authored playback controls and display interpolation. Pause, seek, single-step, time scaling, correction and replay SHALL respect the existing time domains. Frame cadence, device clocks, asset readiness and view count SHALL have no effect on simulation state or the pose at a given sample.

#### Scenario: Uneven cadence and pause

- **WHEN** the same run reaches a clip boundary at two frame rates, pauses, repaints repeatedly, single-steps and resumes at half speed
- **THEN** corresponding samples agree, paused poses stay fixed, one step advances once and the resumed clip follows scaled game time

#### Scenario: Seek across a clip transition

- **WHEN** the player seeks from a completed transition into a partially blended pose and steps forward again
- **THEN** both clip samples and the blend weight agree with uninterrupted playback at those steps and no presentation callback advances the transition twice

#### Scenario: Restored step with late assets

- **WHEN** the player seeks backward while a model is loading and later returns to the captured tail
- **THEN** the first available pose samples the current requested time, the tail restores its recorded state, independent presentation state follows its own lifetime and no crossed cue fires during scrub

### Requirement: Recordable spatial interaction

A pick SHALL be presentation input. A gameplay action derived from it SHALL enter simulation as a validated, recorded step input with stable game identity or world coordinates. Replay SHALL consume that input at its original boundary independently of renderer availability. Inspection and scrubbing SHALL obey existing live-input suspension.

#### Scenario: Pick during live play

- **WHEN** a hit is converted to a game command for the next eligible step and the recording is replayed headlessly
- **THEN** the same command executes once at that step, clears before the step hash and produces the same state sequence without another pick

#### Scenario: Pick crosses a seek

- **WHEN** a GPU result from live play arrives after a seek or a switch to read-only history
- **THEN** it cannot enqueue a command into the inspected state or a later live session

### Requirement: Spatial capture provenance

A captured picture SHALL identify the displayed step, simulation hash, project snapshot and camera set. A missing model, failed pass or stale device generation SHALL surface the incomplete evidence instead of attributing an older picture to the requested step.

#### Scenario: Device interruption at capture

- **WHEN** capture is requested for a selected step during recovery
- **THEN** the result either contains that step's complete restored picture with matching provenance or reports the unavailable frame and reason
