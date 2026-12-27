## ADDED Requirements

### Requirement: Listener-relative acoustics

A displayed or submitted 3D listener SHALL have orthonormal right, up and forward axes. Localization SHALL report signed world height difference, listener-relative azimuth and elevation in radians, and a height band with configurable thresholds. Following sources SHALL share these measurements with immediate and emitted cues.

#### Scenario: Separate direction and height

- **WHEN** a source crosses from ahead to behind a listener and passes above and below its height thresholds
- **THEN** azimuth distinguishes front and rear, the band changes through level, and turning the ear changes the relative vector while preserving world height difference

### Requirement: Per-voice acoustic response

Spatial playback SHALL combine configurable height gain, pitch and spectral cues, distance-dependent absorption, blended priority zones at either endpoint, and an obstruction low-pass with optional transmission and time smoothing. Only the selected voice SHALL receive its parameters. Outputs SHALL report filter, wet send and HRTF support independently and preserve available gain and panning when effects are unavailable.

#### Scenario: Cross an obstruction

- **WHEN** an active source loses line of sight and then regains it with smoothing enabled
- **THEN** gain and cutoff approach their new values over elapsed playback time, and an aperture on the hit collider reduces the obstruction

#### Scenario: Move between regions

- **WHEN** a distant source moves through the blend region of a higher priority acoustic zone
- **THEN** the wet send blends with the underlying region, the high-frequency cutoff respects distance and zone tint, and all routes follow the voice bus

#### Scenario: Release a spatial output

- **WHEN** a spatial voice ends, is stopped, or loses its context
- **THEN** its individual connections are released and the next voice starts with its own parameters

### Requirement: Composite cue transport

A configured cue SHALL trigger eligible layers in declaration order using one localization and at most one obstruction query per sample. Layer selection SHALL use the event step, ordinal and declared index, with separate presentation variation. Each layer MAY define its own weighted files, jitter ranges, delay, bus and distance, height or obstruction gates. The cue SHALL share cooldown, concurrency, cancellation and replay identity while every layer counts against physical capacity.

#### Scenario: Four synchronized layers

- **WHEN** four eligible layers include a delayed layer restricted to a blocked source above the listener
- **THEN** one probe supplies all four, the fourth starts after its configured delay, and repeating the event on a fresh timeline reproduces the clip and parameter choices

#### Scenario: Cancel pending layers

- **WHEN** a caller stops the cue or seeks before a delayed start
- **THEN** all sibling voices and pending starts are retired, and the concurrency slot is available again
