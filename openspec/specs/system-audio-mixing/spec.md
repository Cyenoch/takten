# Audio & Spatial Mixing

## Purpose

`@takten/audio` owns sound events, emitter and listener state, buses, music and mix policy. Backends own device contexts, decoding and playback. Platform supplies host lifecycle and audio capabilities. Asset processing belongs to the build pipeline.

## Requirements

### Requirement: Buses and mix snapshots

The system SHALL use named buses and independent user, scene and snapshot controls and combine overlapping snapshots with documented priority, fades and restoration. On hosts without a requested filter, retain supported gain behavior and report the limitation once.

#### Scenario: Buses and mix snapshots

- **WHEN** a test will overlap pause and low-health snapshots, adjust user volume and remove each snapshot
- **THEN** The active snapshot remains in effect until released. A virtualized loop resumes near its expected position and a music transition respects the downbeat.

### Requirement: Spatial events and voice limits

The system SHALL separate simulation events from device playback and resolve positions and attenuation from the current listener and emitters. Coalesce dense events, enforce per-sound, per-group and global voice limits, and prefer retaining audible voices. Virtualized loops retain phase on return.

The system SHALL expose read-only mix statistics for voice, bus, gain, coalescing and stealing. A silent backend can model voice occupancy using durations.

#### Scenario: Spatial events and voice limits

- **WHEN** a test will trigger 60 identical events in one step while music plays
- **THEN** Voice starts respect the configured limit, no unrelated voice is stolen under the per-sound cap, and rollback yields identical hashes without replaying the sounds.

### Requirement: Music scheduling

The system SHALL support scheduled music transitions, downbeat offsets, same-position transitions and gain ramps. Smooth audible changes and support equal-power crossfades where available.

#### Scenario: Music scheduling

- **WHEN** a test will overlap pause and low-health snapshots, adjust user volume and remove each snapshot
- **THEN** The active snapshot remains in effect until released. A virtualized loop resumes near its expected position and a music transition respects the downbeat.

### Requirement: Host audio resource lifecycle

The system SHALL reuse the platform audio context. Unlock playback according to host rules and bound stream and decoding concurrency, including fades and context replacement. Prioritize active loops after a context change. The system SHALL release streams and listeners on shutdown.

#### Scenario: Host audio resource lifecycle

- **WHEN** a test will exercise first-touch unlock, backgrounding and rapid track switching on web and both mini-game hosts
- **THEN** Confirm the voice budget, one scoped context where available, bounded recovery work and no streams after teardown.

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

### Requirement: Sound variant selection and micro-variation

The system SHALL support per-sound variant pools (`others`) with deterministic hash-based anti-repeat selection (never playing the same clip consecutively when multiple distinct clips exist) and configurable `pitch` and `volume` jitter ranges without touching simulation RNG.

#### Scenario: Anti-repeat variant selection and single-clip fallback

- **GIVEN** a sound configured with weighted `others`, `pitch` range and `volume` range, and a single-clip sound configured only with `pitch` and `volume` ranges
- **WHEN** both sounds are triggered repeatedly from simulation steps and presentation code
- **THEN** the multi-clip sound never selects the same clip consecutively while keeping replay determinism independent of UI plays, and the single-clip sound plays with pitch and volume inside its configured bounds.

### Requirement: Per-sound cooldown and concurrency limits

The system SHALL support per-sound `cooldown` (minimum seconds between non-loop starts, dropping throttled starts without boosting active voices) and `maxConcurrent` (maximum simultaneous active voices per cue), respecting the mixer clock across pause, resume and seek resets while advancing `rise` steps.

#### Scenario: Per-sound cooldown and concurrency throttling with rising pitch

- **GIVEN** a sound configured with `cooldown`, `maxConcurrent` and `rise`
- **WHEN** triggers arrive faster than `cooldown` or exceed `maxConcurrent` active voices, across pause and timeline seek transitions
- **THEN** throttled triggers are dropped without boosting active voices or stealing unrelated voices, clock time does not advance while paused, timeline seeks reset cooldown state, slots reopen as active voices end, and `rise` pitch continues climbing across throttled triggers.
