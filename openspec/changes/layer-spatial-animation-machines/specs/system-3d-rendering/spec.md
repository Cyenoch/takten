# Spec Delta — C1 · REQ-015, PERF-007

## ADDED Requirements

### Requirement: One composed skeletal sample per actor

Every current view, shadow, attachment and displayed pick at the same sample SHALL share the final layered actor pose. A held view SHALL preserve its last published sample. Diagnostics SHALL distinguish pose evaluations, palette uploads and draws per actual primitive. Layer count SHALL add no duplicate model instances.

#### Scenario: Two views during a reaction

- **WHEN** a camera and a live portrait see a reacting actor while a third view holds a previous image
- **THEN** one current evaluation supplies both live views, the hand socket, shadow and live pick, while the held pick matches its older image
- **AND** the draw report charges visible primitives by pass and a hidden actor with no pose consumers adds no skeleton clone or upload

#### Scenario: Late model and changed skin

- **WHEN** a model finishes loading after a crossfade starts and a compatible skin is selected during replay
- **THEN** the model joins the current layered phase, retains actor-local weights and has no stale palette or attachment after restore

### Requirement: Same-frame socket effects

The system SHALL expose named frame positions for input, scene bindings, pose inputs, animation, direct model clocks, socket consumers, visual effects and transforms before collecting views. Effects started from a solved socket SHALL appear on that display regardless of plugin registration order.

#### Scenario: First displayed shot

- **WHEN** a moving operator changes stance and fires, and a socket callback creates the tracer and starts the flash
- **THEN** the first displayed tracer and the age-zero flash share that frame's world-space muzzle
- **AND** presentation anchors include current parent and local transforms while simulation anchors use displayed interpolation
- **AND** current shield breaks appear on the same display, with transforms available to cameras before drawing

#### Scenario: Pause and advance a live play

- **WHEN** execution pauses during a play, advances one manual step and resumes
- **THEN** paused displays hold the play, the manual step advances it once and normal playback resumes without a duplicate trigger or elapsed-time burst
- **AND** a timeline seek discards obsolete plays
