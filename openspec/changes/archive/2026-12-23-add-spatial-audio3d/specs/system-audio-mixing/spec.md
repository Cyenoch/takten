## ADDED Requirements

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
