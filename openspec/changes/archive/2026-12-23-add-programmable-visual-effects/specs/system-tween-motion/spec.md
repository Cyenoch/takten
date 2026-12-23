# Spec Delta

## MODIFIED Requirements

### Requirement: Repeatable effect sampling

With identical content, placement, overrides, seed, admission, input history and profile, a composition SHALL reproduce its sample at a given local time across display rates, silent seeks and layer isolation. Finite CPU recipes, identities and events SHALL match exactly. GPU values and images SHALL meet declared tolerances. Playback SHALL consume no simulation randomness or state and SHALL respect gameplay event identity and rollback windows.

#### Scenario: Seek to the same history-dependent pose

- **WHEN** an author plays through a trail and a death child, seeks back across their start and returns to the same time after muting another layer
- **THEN** the visible layer reproduces its particles, trails and children, the earlier sample contains no future residue and the preview emits no external callbacks, audio or game events

#### Scenario: A corrected step and two legitimate occurrences

- **WHEN** two same-key occurrences in one step start two effects and a rollback replays that step
- **THEN** the corrected run presents each original occurrence once and matches the simulation hashes and event stream of a run with visual playback disabled

#### Scenario: Scrub an attached effect

- **WHEN** an author scrubs before and after two hits while the source moves, changes scale and pauses
- **THEN** local hit positions, particle tracks and remaining tails match forward playback using the recorded transforms, clock intervals and occurrences, and a missing required interval reports an unavailable sample

## ADDED Requirements

### Requirement: Sustained effect ownership

A caller SHALL be able to start, hold, resume, stop emission and cancel an instance. A sustained instance SHALL run beyond a single authored cycle with bounded live work. Stopping emission SHALL suppress new births and pending starts while allowing existing output to finish within a declared tail. Cancellation, scene exit, recording jumps and shutdown SHALL retire owned resources and pending inputs exactly once.

#### Scenario: Finish a channelled effect

- **WHEN** a caster maintains a looping vortex for 30 seconds, holds and resumes it, then stops emission while a delayed burst, live sparks and ribbons remain
- **THEN** looping has bounded residency, the hold preserves the sample, the delayed burst is suppressed, the existing sparks and ribbons drain by the tail deadline and the instance returns its budget

#### Scenario: Reuse an instance slot

- **WHEN** a stopped instance is cancelled twice, its storage is reused and its former owner sends a late event
- **THEN** the old handle cannot affect the replacement, the caller can identify the retired target and the new output keeps its own seed, inputs and clocks

### Requirement: Moving effect anchors and live input

Instances SHALL accept typed parameter updates and timestamped events independently. An anchor SHALL resolve a point, live entity, bone or socket in the correct World and generation. Local impacts SHALL use the transform at contact, with a declared response to lost anchors. A batch with an invalid input SHALL leave the entire previous sample intact.

#### Scenario: Two hits on a moving shield

- **WHEN** the same shield takes two hits on different sides 0.45 seconds apart while turning, then its radius changes
- **THEN** both waves remain attached to their own local surface positions at independent ages, the radius changes for both, and a second shield sharing the asset receives neither hit

#### Scenario: Lose the blade socket

- **WHEN** a sword's owner disappears during a swing and the slot is immediately reused
- **THEN** the ribbon stops adding samples and drains in world space or cancels according to its authored policy, with no segment connecting to the replacement

#### Scenario: Apply a parameter batch

- **WHEN** a caller changes color and strength together with a vector of the wrong dimension
- **THEN** the whole update fails at the named input, neither valid value leaks into the next frame and a corrected batch takes effect together

### Requirement: Ordered input and clock history

Each instance SHALL use its chosen real or scaled presentation clock. Input order SHALL account for occurrence identity, sub-frame time scale changes, explicit holds, late delivery and single steps. Live playback SHALL bound queued work and history. Silent inspection SHALL consume captured inputs without invoking external side effects.

#### Scenario: A freeze expires during slow motion

- **WHEN** a 30 ms freeze and 60 ms of half speed start together on an unrestricted clock, and a 100 ms frame consumes 30 ms frozen, 30 ms at half speed and 40 ms at normal speed
- **THEN** an existing real-time instance advances 100 ms and a scaled instance advances 55 ms, coincident impacts stay distinct and stepping once while paused adds exactly one simulation step to each

#### Scenario: Queue a hit during an explicit hold

- **WHEN** an instance is held, two ordered hits arrive at its held time and the author previews the hold before resuming
- **THEN** the held picture stays fixed, resuming shows both impacts once at the held time in occurrence order and a duplicate delivery of either key and occurrence adds nothing

#### Scenario: Late delivery and history eviction

- **WHEN** a hit arrives after part of its lifetime and a second hit predates the retained history
- **THEN** the first samples at its elapsed age using the recorded anchor, the second reports its unavailable history or proven expiry, and neither restarts at the current position
