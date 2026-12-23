## ADDED Requirements

### Requirement: Locate and route on walkable floors

A spatial route SHALL start and end on compatible surfaces within explicit horizontal and vertical search bounds. It SHALL respect the baked radius, height, slope and step limits, named area costs and link direction. Ambiguous floor selection, invalid endpoints, no route, pending work, partial progress and a complete corridor SHALL be distinguishable. Arrival SHALL require the actor to reach the requested destination on its floor.

#### Scenario: Bridge over a tunnel

- **WHEN** two agents share X and Z on decks four metres apart with no connecting path
- **THEN** each locates its own deck, a cross-deck request reports unreachable or an explicitly requested partial endpoint, and neither agent reports arrival on the other floor

#### Scenario: Equidistant landing

- **WHEN** a wide vertical search spans two equally close disconnected floors
- **THEN** the result identifies the ambiguity until an explicit surface or tighter bound selects one, and a point outside all allowed bounds is reported separately

#### Scenario: Clearance and cost

- **WHEN** the short route has a low lintel, a thin ramp and a high-cost surface while a longer alternative is clear
- **THEN** an incompatible profile cannot use the shortcut, compatible profiles honor travel costs and every smoothed leg stays on the selected corridor

### Requirement: Reproducible spatial route work

Games SHALL be able to cap search expansions, route starts, retries and path capacity. A fixed-step scheduler SHALL preserve service order and progress through pause, restore and cold caches. Changes of goal, displacement, link state or bake identity SHALL invalidate stale work before use. Inspection SHALL report repeated work and resource exhaustion separately from unreachable goals.

#### Scenario: Restore a sliced search

- **WHEN** a crowded map queues routes with a one-expansion budget, pauses between expansions and resumes in a fresh App from a checkpoint
- **THEN** each step spends at most the configured work, reports any reconstruction cost and produces the same completion steps, corridor order and hashes as uninterrupted play

#### Scenario: Close a gate during a search

- **WHEN** one route crosses a newly closed gate, another occupies a disconnected deck and a third request changes destination
- **THEN** the invalid route stops before crossing, the changed request cannot publish the old goal, and the unrelated valid route continues

#### Scenario: Exhausted path storage

- **WHEN** a path exceeds the configured corridor capacity
- **THEN** the request reports the limiting resource and cannot be mistaken for an arrival or a physically disconnected destination

### Requirement: Controlled passage and avoidance

Spatial steering SHALL use solved position and relative velocity, constrain desired velocity by turn, acceleration, corridor and stopping limits, and consider only neighbors with relevant vertical occupancy and reachable local space. A directed link SHALL hand movement to its selected traversal action until completion or cancellation. The actor's movement owner SHALL have final authority over displacement.

#### Scenario: Opposing traffic and a stacked floor

- **WHEN** two agents approach a one-body doorway from opposite sides with a waiting bay and a third walks immediately overhead
- **THEN** the opposing agents yield in repeatable order and both pass, the third has no influence and the door frame blocks any attempted shortcut

#### Scenario: Miss a crossing

- **WHEN** a one-way link is selected for a jump or lift, then the action is cancelled or lands off the destination surface
- **THEN** steering resumes only after locating a valid landing or replanning, the actor never snaps across the gap, and the reverse direction stays unavailable

#### Scenario: Blocked steering

- **WHEN** a movable crate blocks the next leg while a character is walking
- **THEN** progress follows the solved capsule, a bounded stall causes a retry or a blocked result, and removing the crate permits a new route without a burst of old intent

### Requirement: Spatial awareness for AI

AI SHALL evaluate range, three-dimensional field of view and filtered line of sight against a committed physical scene. Explicit gameplay noise SHALL carry a source, position, range and step. Bounded sensing, remembered positions, expiration and wake decisions SHALL follow simulation steps and full entity lifetimes independently of camera visibility or sound playback.

#### Scenario: Sight and hearing disagree

- **WHEN** an observer faces a subject across a solid floor, a noise occurs within range and a sensor lies between them
- **THEN** the solid occludes sight, the observer records the heard position without marking the subject visible and a silent replay makes the same decision

#### Scenario: A forgotten target

- **WHEN** the subject moves out of the vertical field of view, is destroyed and its slot is reused during a rollback window
- **THEN** the old position expires on its configured step, the replacement inherits no target or reservation and replay reproduces each wake and forget decision

#### Scenario: Many candidates

- **WHEN** several observers exhaust the line-of-sight budget before all tests finish
- **THEN** unserved checks remain pending, visible targets use a stable tie-break, and repeated inspection spends no simulation work

### Requirement: Bounded sight and path-based hearing

Games SHALL be able to limit observer scans, candidate tests, sight rays and hearing path expansions for 2D and 3D agents per fixed step. Deferred work SHALL retain the original noise position and step, respect memory expiry, yield fairly and distinguish pending evidence from a negative observation. Capacity exhaustion SHALL identify the limiting queue. Unbudgeted planar games SHALL retain current sensing timing.

#### Scenario: A blocked planar crowd

- **WHEN** sixteen 2D guards check thirty-two occluded candidates every step with eight rays available
- **THEN** each step issues at most eight sight rays, every guard receives service, and deferred observations neither clear a current sighting prematurely nor extend its memory

#### Scenario: Late hearing and rollback

- **WHEN** an agent hears along paths, a one-step noise waits behind a prior search, the map changes and the world restores mid-search
- **THEN** the route is checked against current passability within its expansion allowance and a successful sample records the original position and step exactly once

#### Scenario: Stale evidence

- **WHEN** a queued observation outlives its memory window, loses its observer or would replace a newer sighting
- **THEN** it is discarded without waking a recycled entity or overriding the more recent target and the reason is inspectable
