# Spec Delta

## ADDED Requirements

### Requirement: Committed capsule pose history

A room SHALL retain a bounded, tick-addressed history of completed poses from placement onward. Samples SHALL identify network actor, life and continuity segment. A fractional sample SHALL interpolate only consecutive observations of the same living identity within one segment. Missing, retired or uncommitted observations SHALL never supply a fabricated target.

#### Scenario: Interpolate a moving capsule

- **WHEN** one actor moves from X = 2 to X = 4 between two committed ticks, the owner reuses its input storage and the host asks for fraction 64 of 256
- **THEN** the sampled centre is X = 2.5, discrete properties come from the earlier observation and an exact tick remains available without a successor

#### Scenario: Lose continuity

- **WHEN** a target teleports, dies, respawns, leaves a hole or reuses a slot between adjacent samples
- **THEN** a fractional query spanning the break yields no interpolated target for that slot and other continuous actors remain eligible
- **AND** a formerly valid historical pose cannot hit a currently dead or replaced actor

#### Scenario: Wrap, fail and restore

- **WHEN** a 16-column history wraps, a step fails, or a checkpoint replaces the timeline at the same tick
- **THEN** overwritten and failed ticks are unavailable, a rejected write preserves earlier columns and a replacement timeline exposes only reconstructed history from its own run

### Requirement: Server-bounded historical view time

At 60 Hz, a command executing at tick t SHALL select target time from committed history through H = t − 1, limited to the last twelve steps and at most 200 ms. The server SHALL constrain the requested tick and 1/256 fraction using trusted delay, approved interpolation allowance, measured input wait and jitter. It SHALL record the decision and expose clipping and fallback reasons.

#### Scenario: Check both limits

- **WHEN** H is 120, the approved age window reaches 200 ms and requests land at 108, one fraction earlier and exactly 120
- **THEN** 108 is admissible, the older request is clipped to 108 and the newest request is also subject to the approved minimum age
- **AND** no chosen time exceeds 120 or uses a thirteenth step

#### Scenario: Prevent a second latency adjustment

- **WHEN** round trip is 100 ms, approved interpolation is 50 ms, measured wait is one step and a player requests H minus ten ticks at 60 Hz
- **THEN** the chosen time equals the requested instant and the shooter retains the current authoritative firing pose

#### Scenario: Recover an uncertain clock

- **WHEN** the request is missing, in the future or uncalibrated, or the actor is controlled by the server
- **THEN** an uncertain client uses a bounded trusted estimate or the latest available boundary with a reason, and a server actor uses H
- **AND** replay at a different network delay reproduces the recorded decision, target order and simulation projection
