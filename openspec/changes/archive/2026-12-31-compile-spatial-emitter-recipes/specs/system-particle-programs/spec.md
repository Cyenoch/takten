# Spec Delta — E1 · REQ-020, PAIN-005

## ADDED Requirements

### Requirement: Spatial emitter recipes

Authors SHALL be able to compile typed burst and rate recipes into ordinary spatial particle programs, bind them through a scene emitter or a cancellable burst, and reuse them in effect compositions. Seed, emitter and birth ordinal SHALL determine spawn samples. Output attributes SHALL have checked types, units and spaces. Playback SHALL isolate visual randomness and state from gameplay.

#### Scenario: Repeat a moving emitter

- **WHEN** a point burst, a cone burst and a spherical rate emitter run from identical seeds at different display cadences, first locally attached and then in world space
- **THEN** samples at equal program ticks match on the same execution profile, local particles follow the emitter, world births retain their motion and gameplay hashes agree

#### Scenario: Reject a bad recipe

- **WHEN** a cone half-angle exceeds pi, lifetime is reversed, drag is negative, curve keys repeat, opacity exceeds one or a beam or ribbon references a missing spatial vector
- **THEN** the diagnostic identifies the recipe and offending field before binding and directs unsupported attribute generation to the full program

#### Scenario: Pause or cancel an emitter

- **WHEN** scaled and real-time plays enter a simulation hold and the caller cancels one twice
- **THEN** only the real clock advances during the hold, cancelled output and future births stop and the play releases its reservation exactly once

### Requirement: Sampled spatial recipe contact

Program ticks SHALL apply gravity, drag and motion in declared units, resolve plane crossings or bounded read-only sweeps at impact time and expose ordered contact and death events. Replay SHALL use the required collision history, an explicit equivalent alternative or a located failure. Visual contacts SHALL have no authority over gameplay.

#### Scenario: Bounce before death

- **WHEN** a fast particle crosses a plane or swept solid within one tick and expires after the hit
- **THEN** the particle responds at the first crossing with the declared restitution and friction, contact precedes death and another view repeats neither event

#### Scenario: Query history unavailable

- **WHEN** a replay lacks the selected tick's collision sample or a profile cannot execute the declared query
- **THEN** the play uses its declared alternative with provenance or rejects the affected layer with the missing input and tick, without synthesizing contact
