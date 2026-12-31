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

### Requirement: Oriented spatial listening

An opt-in 3D mix SHALL locate moving sources and oriented listeners in metres using the displayed sample. It SHALL support a rigid listener pose or a selected published view, use linear attenuation between configured distances and pan along listener-local right. At coincident positions local pan SHALL be centered and gain full. Planar and unpositioned playback SHALL keep their current units and selection.

#### Scenario: Turn and climb

- **WHEN** a sound is four metres to the right of a listener with full volume at two metres and silence at six, then the listener turns halfway around
- **THEN** the distance gain is one half at both orientations and full stereo pan changes from right to left

#### Scenario: Sound directly overhead

- **WHEN** the same source moves directly above the listener and then beyond the maximum distance
- **THEN** vertical separation contributes to attenuation, horizontal pan centers and a new distant sound consumes no voice

#### Scenario: Listen through a moving view

- **WHEN** a camera's displayed pose differs from its entity during a transition and a texture view also draws
- **THEN** a listener explicitly following the canvas shot hears its displayed basis and the texture view contributes nothing unless selected

### Requirement: Choose a single spatial mix

The mixer SHALL choose eligible listeners by dimension, World and explicit selection. Eligible presentation listeners SHALL take precedence within their dimension. Multiple listeners SHALL yield one voice using greatest distance gain, shortest distance and stable identity in order, preserving caller order for tied explicit planar lists. Viewport panning SHALL use the winner's viewport. The mixer SHALL define behavior when a listener is lost.

#### Scenario: Identical slots in split screen

- **WHEN** a presentation and simulation listener share a numeric slot, two presentation listeners tie and one selected listener is removed
- **THEN** one stable listener controls one voice, a recycled slot cannot inherit a selection and the game listeners resume when presentation listening ends

#### Scenario: No listener has existed

- **WHEN** a 3D one-shot plays before the first listener while a planar listener is active
- **THEN** the spatial sound starts centered at requested volume independently of planar coordinates and the planar mix keeps its own listener

### Requirement: Bounded acoustic obstruction

An opted-in source SHALL attenuate through a solid obstruction between its selected listener and emitter. A per-frame query budget, layer filters, sensor exclusion, endpoint exclusions and explicit first-commit behavior SHALL govern the read-only checks. Gain changes SHALL affect only that source. Stale results SHALL be discarded on listener, source, physics generation or timeline replacement.

#### Scenario: Close a filtered door

- **WHEN** a door closes between a listener and two sources on the same bus, blocking one segment with a sensor nearer the ear
- **THEN** only the blocked voice approaches its configured occluded gain, opening the door restores it and the bus retains its other effects

#### Scenario: More sources than queries

- **WHEN** three continuously audible loops share one query per frame and the game restores a different history at the same step
- **THEN** every loop receives a turn within three eligible frames, inspection reports deferred checks, old obstruction is discarded and pre-commit playback uses explicit unoccluded status

### Requirement: Spatial output and voice continuity

Spatial events, immediate playback and following emitters SHALL share bus gain, rate, variation, coalescing, limits and correction rules with other sounds. The effective panning, phase recovery and output path SHALL reflect current device support. A gain-only path SHALL retain distance and obstruction. Device loss, seek and disposal SHALL release stale voices and pending work.

#### Scenario: Rollback across a beacon cue

- **WHEN** a confirmed one-shot is crossed again during correction, then a new cue is reached after a silent scrub
- **THEN** the original cue is audible once, scrub starts no voice, the new cue plays once and the same recording has identical simulation hashes with silent output

#### Scenario: Recover a moving loop

- **WHEN** an audible loop leaves range, returns, loses its context and resumes on a gain-only device
- **THEN** it occupies no physical voice out of range, returns at the tracked phase where offsets are supported, reports any restart explicitly and preserves attenuation without duplicate voices

#### Scenario: Shared voice limit

- **WHEN** two views hear a burst while a spatial loop, a UI sound and music are active
- **THEN** the mixer applies one set of cue, group and total voice limits, keeps the configured music path and releases all acquired voices on close

### Requirement: Current listener poses and planar continuity

A presentation caller SHALL be able to replace its active listener poses before immediate playback in either dimension without editing derived transforms. A 2D source SHALL be able to use bounded planar obstruction and the shared virtual loop clock. Existing planar selection priority, explicit listener lock and viewport pan SHALL remain available.

#### Scenario: Moving split-screen ears

- **WHEN** a two-seat game submits the current 2D positions, viewport centers and enabled seats before a positioned impact in the same frame
- **THEN** the impact uses the new winning position once, without waiting for transform propagation, and releasing the selection restores the ordinary listeners

#### Scenario: Silent travel with a rate change

- **WHEN** a four-second planar loop plays for one second, goes out of range for one second at twice normal playback speed, pauses for a further second and returns
- **THEN** a device supporting offsets resumes the same variant at three seconds with one voice and a device requiring restart reports that limitation

#### Scenario: One planar wall and a locked listener

- **WHEN** a 2D solid obstructs one of two loops sharing a bus and the explicitly locked listener is destroyed
- **THEN** only the obstructed source attenuates, the listener's last location remains locked until selection changes and its slot replacement acquires no implicit lock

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

### Requirement: Scoped sound pool preparation

The mixer SHALL prepare declared sound handles and every selectable alternate clip on the active output, within its decoding and memory limits. Preparation SHALL respect host unlock and suspension and reserve usable audio resources without starting voices or changing mix or variation state. Readiness SHALL identify the output generation and clip revisions and expire when those resources become unusable.

#### Scenario: Prime a pool before the first voice

- **WHEN** a weighted sound pool is prepared twice by independent scopes, one scope closes and each clip is subsequently used on a decoded output
- **THEN** each required buffer is decoded once for that generation, the survivor retains it and first use performs zero additional decodes
- **AND** active voice count, cooldown, anti-repeat selection, pitch, bus gain and simulation randomness match an equivalent run with the same clips already available

#### Scenario: Distinguish available files from usable output

- **WHEN** all files are loaded but the host awaits a gesture, is suspended or offers only a streaming path without verifiable priming
- **THEN** the request exposes the blocking condition, cannot certify audible readiness and can qualify after the host provides the required capability
- **AND** silent inspection reports validation only and preparation never fabricates a gesture or plays a muted test voice

#### Scenario: Lose decoded residency

- **WHEN** a context changes during decoding or memory pressure forces a prepared buffer out while its logical handle is still loaded
- **THEN** the previous evidence expires before reuse, stale decodes cannot repopulate the new output, active loop recovery retains its priority and renewed preparation checks every selected clip on the current output
