# Spec Delta

## ADDED Requirements

### Requirement: Fixed-step spatial timelines

A spatial timeline SHALL identify its scene launch, positive step rate, duration and cuts on an integer step axis. The first cut MUST start at zero. Later cuts MUST be strictly ordered and select a complete named camera. A track or clip SHALL address a stable role and property. Invalid documents SHALL identify the source file and offending field before publication.

#### Scenario: Overlapping or ambiguous edits

- **WHEN** an edit introduces duplicate cut times, an unknown camera, competing lens tracks, a fractional event step or overlapping action clips on the same binding
- **THEN** the rejected change identifies each failing path and the previous accepted sequence remains playable

#### Scenario: Versioned playback

- **WHEN** two Apps use the same asset path and an author changes the sequence for one App
- **THEN** the edited App samples the new version, the other keeps its original sample and the changed input participates in the playback content identity

### Requirement: Reusable spatial camera cuts

The active shot SHALL sample position, aim and lens on the shared timeline. A camera MAY track a live actor or prop using an authored offset. Lens controls SHALL support either focal length with vertical sensor size or vertical field of view. Depth of field SHALL support a keyed focus distance or the aim distance, aperture and blur radius. Sampling SHALL be independent of prior camera choices.

#### Scenario: Return to a tracked camera

- **WHEN** the timeline cuts to an insert, returns to a moving camera and is sampled backward and forward across the cut
- **THEN** each cut immediately selects its destination, the moving camera samples its own path at that step, and aim and focus use the selected step's subject position

#### Scenario: Correct lens units

- **WHEN** the sensor height and focal length are 24 and 12 millimetres and the camera aims at a point five metres away
- **THEN** the perspective view has a vertical angle of 90 degrees and its default focus is five metres away
- **AND** a keyed focus distance overrides that distance and a missing required subject produces a located error

### Requirement: Actor, prop and sound timing

Actor and prop paths, action spans, sound clips, subtitle references and one-shot events SHALL share the scene clock. Spans include their start and exclude their end. An absolute sample SHALL recover the clip's local position from its start, offset and rate. Only forward simulation consumes events. Seeking, inspection and skipping MUST NOT emit skipped sounds or duplicate consequences.

#### Scenario: Inspect a handoff

- **WHEN** an actor transfers a prop as a caption ends, a second action starts and a sound cue coincides with an event
- **THEN** the new action takes effect on the transfer step, the old caption has ended, and the fixed step observes the marker before the sound cue in stable declaration order
- **AND** repeated display samples of that step dispatch nothing

#### Scenario: Retimed clips meet at a cut

- **WHEN** an action ends at step 13 at 1.1× speed and a nested clip begins at source step 10 at 10× speed
- **THEN** its marker immediately before step 43 runs before the next action begins
- **AND** its marker and audio cue at step 43 stay silent, including when playback advances in multiple steps

#### Scenario: Resume or skip during a take

- **WHEN** the game restores the middle of a sequence and plays forward or completes its remaining gameplay transitions on skip
- **THEN** a replay produces the uninterrupted state and event order, a skip reaches the same playable state and pending presentation effects are released on exit
