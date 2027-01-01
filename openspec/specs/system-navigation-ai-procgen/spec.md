# Navigation, AI & Procedural Generation

## Purpose

`@takten/navigation` owns grid and polygon routes, flow fields, links, clearance and avoidance. AI owns behavior, perception, action selection and squad coordination. Procedural generation owns seeded layouts and terrain sources. Physics and tilemap provide geometry through explicit integration points.

## Requirements

### Requirement: Incremental routes and clearance

The system SHALL route against committed map state using named areas, traversal costs, one-way links and agent radius. Respect clearance in smoothed and direct segments. Invalidate only affected routes and fields, rebuild dirty regions and publish edits at a deterministic boundary.

#### Scenario: Incremental routing and deterministic work budgets

- **WHEN** a test will route 500 agents through a modified map
- **THEN** Measure per-step expansions and new fields against configured limits. Compare served order for warm and cold caches and local repairs against full rebuilds. Validate clearance for large agents and convergence through single-cell doorways.

### Requirement: Deterministic navigation work budgets

The system SHALL meter expansions, new field creation and retries with explicit operation limits and schedule pending jobs in stable order across cache states and record actual and repeated work. The system SHALL reject or safely resolve zero-cost traversal cycles and recheck staggered steering immediately on changed goals, map edits or displacement.

#### Scenario: Incremental routing and deterministic work budgets

- **WHEN** a test will route 500 agents through a modified map
- **THEN** Measure per-step expansions and new fields against configured limits. Compare served order for warm and cold caches and local repairs against full rebuilds. Validate clearance for large agents and convergence through single-cell doorways.

### Requirement: Steering and passage clearance

The system SHALL separate desired navigation velocity from physical movement and keep stable tie-breaks in avoidance and expose acceleration, turn limits and slowing distances. Handle idle blockers and narrow passage congestion without permanent stalls.

#### Scenario: Steering and passage clearance

- **WHEN** a test will route 500 agents through a modified map
- **THEN** Measure per-step expansions and new fields against configured limits. Compare served order for warm and cold caches and local repairs against full rebuilds. Validate clearance for large agents and convergence through single-cell doorways.

### Requirement: Restorable AI and squad coordination

The system SHALL store AI state, perception memory, squad reservations and scheduling in restorable data and support interruptible reactions, patrol, navigation and animation actions. The system SHALL reject recursive behavior asset references and release reservations when owners leave and keep diagnostics read-only.

#### Scenario: Restorable AI and squad coordination

- **WHEN** a test will surround a target with a squad whose concurrent actions are capped
- **THEN** Observe the cap at every step, release a reservation when an actor is removed and recover the same suffix after rollback.

### Requirement: Reproducible seeded generation

The system SHALL derive independent seeds for layout, content and other random streams. Procedural output preserves reachability and valid boundaries. Time-sliced generation matches single-pass output given the same seed and work.

#### Scenario: Reproducible seeded generation

- **WHEN** a test will generate a corpus of seeded maps in both single-pass and time-sliced modes
- **THEN** Compare canonical output across hosts, align doors, verify goal reachability and ensure keys precede their locks. An extra loot draw leaves layout bytes unchanged.

### Requirement: Repeatable one-time generation with protected authored values

One-time generation SHALL produce ordinary editable content from declared inputs, stable output keys and a seed. Repeating placement SHALL preserve existing authored values and unrelated objects by default, report conflicting keys and require an explicit reviewed replacement to overwrite occupied targets. Identical output SHALL create no duplicate or undo entry.

#### Scenario: Regenerate after a manual adjustment

- **WHEN** an author places twelve lights, adjusts one in the Inspector, adds a separate decoration and repeats the same placement
- **THEN** eleven matching lights are skipped, the edited light is reported and preserved, the decoration persists, and the operation creates no additional history.

#### Scenario: Replace selected targets only

- **WHEN** an author explicitly selects one changed target for replacement and previews and commits the batch
- **THEN** that target receives the generated values, untouched objects retain their stable references, and undo restores the manual adjustment.

#### Scenario: Repeat seeded generation across hosts

- **WHEN** a project generates the same bounded tile region with identical constraints, protected cells and seed in Editor and CLI
- **THEN** both produce identical canonical cells or matching constraint diagnostics, and an unsatisfiable plan leaves the original map intact.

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

### Requirement: Query a continuous large walkable map

Location and route queries SHALL cover every occupied region in a baked map. Partition boundaries SHALL preserve traversable clearance, floor identity and directional restrictions. Inspection SHALL support stable pages of the same ordered map, reflect live crossing state and leave search work and simulation state unchanged.

#### Scenario: Travel between distant regions

- **WHEN** endpoints are on opposite sides of a connected slope with a traversable threshold near a partition boundary
- **THEN** each endpoint projects within its requested limits and a route with sufficient capacity crosses the boundary and reaches the selected floor

#### Scenario: Exact playable edge

- **WHEN** a position lies on a walkable edge at the maximum tile coordinate and horizontal tolerance is zero
- **THEN** the edge remains locatable while points beyond the edge with the same tolerance are outside

#### Scenario: Gaps and separated floors

- **WHEN** a query crosses an empty region, wall or height discontinuity beyond the profile's step limit
- **THEN** it gains no walkable shortcut and a directed crossing permits only the authored direction

#### Scenario: A nearby goal on an isolated polygon

- **WHEN** both endpoints project onto different walking components of a surface with no authored crossings and the request requires a complete route
- **THEN** the route reports unreachable without spending expansions or frontier storage, even if the origin component exceeds the configured capacity
- **AND** requesting partial progress still searches the reachable component and can return a partial path

#### Scenario: Resume a search beyond 65,535 states

- **WHEN** a connected route requires more than 65,535 retained search states and fits the configured frontier
- **THEN** the agent respects the expansion limit at every step and a fresh world restored from a pending checkpoint produces the same next state, path and cost
- **AND** an insufficient frontier reports its own capacity error and releases the active search

#### Scenario: A proven route needs more slots than the suffix pool can address

- **WHEN** the verified route extends at least 65,536 entries beyond the active window
- **THEN** the agent reports the full requested size and suffix exhaustion, leaving every free slot available to the next request

#### Scenario: Walk a long route

- **WHEN** a walking agent with bounded acceleration follows a verified route across sloped tiles and around corners shared by several polygons
- **THEN** it can advance through successive windows without exhausting retries at shared boundaries and a checkpoint restores the same pending work

#### Scenario: Stop on a sloping surface

- **WHEN** an agent starts or finishes on a walkable slope near a polygon boundary and the nearest edge in three dimensions lies outside the stopping distance
- **THEN** planning, resumption and the final window preserve the walkable horizontal coordinates and the agent arrives within the requested stopping distance

#### Scenario: Turn through a partial tile portal

- **WHEN** two tiles expose different lengths of a shared edge and the route turns at the end of their overlap beside an angled obstacle
- **THEN** the agent follows the proven corridor around the corner on its first attempt and preserves the requested position beyond the seam

#### Scenario: Reach a projected endpoint on an angled boundary

- **WHEN** a solved foot reaches the requested point on the slanted boundary of the last polygon
- **THEN** it arrives without a retry, and a stopping radius that extends past a wall still requires a visible route across polygons

#### Scenario: Recover from a solved displacement beside a turn

- **WHEN** the movement owner steps a short distance across a shared portal into an adjacent walkable polygon or just beyond the eroded boundary at a corner
- **THEN** the agent can continue within its movement budget on the same leg without a new search, while a wall, another floor or a required crossing still separates the route

#### Scenario: Turn from a solved foot just short of a shared vertex

- **WHEN** an external motor finishes a corner inside the normal progress tolerance and the next step can cross the shared vertex along its current walk
- **THEN** the agent steers into the next leg at once, and any step that the walk cannot reach still respects the wall

#### Scenario: A quantized step reaches a partial portal

- **WHEN** quantization leaves a solved foot within the turn tolerance on the incoming face and the next step follows the edge of the outgoing face
- **THEN** the agent continues through the shared turn on its current walk without consuming a retry
- **AND** an obstructed step still respects the wall and the movement owner retains control of the pose
- **AND** a quantized walk along the opening stays on the traversable side of the seam

#### Scenario: A solved foot beside a shared turn

- **WHEN** the foot lands on a third face within walking tolerance of a turn and a chain of ground portals meets it within that tolerance
- **THEN** the walk may resume on the connected leg with no retry
- **AND** two coincident boundaries with no such connection remain separated

#### Scenario: Two turns share a horizontal position

- **WHEN** consecutive ordinary turns at the same horizontal position are within the solved foot's vertical tolerance
- **THEN** the agent steers toward the next unreached waypoint in the same step and retains required crossings, final positions and the usual acceleration limits
- **AND** a zero desired velocity preserves the motor's current heading

#### Scenario: Continue along an oblique edge to a tile opening

- **WHEN** an externally solved step ends on a slanted boundary short of a portal and the local ray reports no starting polygon
- **THEN** the agent can advance on its current polygon toward the opening within the proposed speed and reach the destination with retries disabled

#### Scenario: A solved displacement short of an opening

- **WHEN** a displaced foot stops advancing against a wall beside the next portal on this walk
- **THEN** the agent can approach that opening within its movement budget without crossing the wall or retrying
- **AND** this correction cannot use another floor or skip a required action

#### Scenario: A slide along a wall away from the next opening

- **WHEN** momentum carries an agent along an angled wall and the next opening remains visible from the same convex face beyond one body radius
- **THEN** the agent can reach the opening and its original destination on the current path with retries disabled
- **AND** the correction uses the current movement limits and walk, keeps any required crossing and still detects a stationary body

#### Scenario: Continued lateral drift at a path boundary

- **WHEN** small repeated outward displacements leave a solved body within horizontal projection range on the current walking leg
- **THEN** movement can bring the body back toward that leg and reach the goal within the speed and steering limits
- **AND** correction uses the accepted floor, excludes other crossing actions and does not extend the projection range

#### Scenario: Contact jitter near a turn

- **WHEN** the solved foot oscillates around a fixed distance from the same waypoint
- **THEN** the normal stall allowance leads to a retry or a blocked result, even after restore
- **AND** cumulative forward steps smaller than the progress tolerance can still keep the walk active

#### Scenario: Displacement across thin walkable faces

- **WHEN** an externally solved step crosses several thin faces beside a tile vertex within the profile radius
- **THEN** the current walk can continue across a direct traversable segment to the same leg without a new search
- **AND** a wall, a separated floor, an unclaimed crossing or displacement beyond the radius still prevents that recovery

#### Scenario: A solved step moves past an intermediate turn

- **WHEN** a solved step stops closing the gap within a body radius of a turn and the next waypoint is directly walkable on the current leg
- **THEN** the character can proceed to that waypoint while retaining normal acceleration and avoidance
- **AND** a hidden waypoint, another level, a final destination and a required action still use their original checks

#### Scenario: Inspect a remote page

- **WHEN** a client requests a late page of a large map or restricts inspection to a floor with an attached crossing
- **THEN** total count and ordered rows match the selected range, crossing state reflects the queried step and a repeated page consumes no simulation expansions

### Requirement: Editable navigation on overlapping floors

A grid SHALL address walking cells by their horizontal coordinates and floor. Area costs, clearance, carving, straight segments, nearest points and avoidance SHALL respect that floor. Cell paths, world paths and flow fields SHALL cross between floors only through available directed links. A route SHALL identify the floor of each waypoint. An omitted floor on a single-storey map SHALL select ground level.

#### Scenario: Shared horizontal coordinates

- **WHEN** a player blocks one of two vertically aligned passages and two agents seek the same horizontal position on different floors
- **THEN** only the affected passage closes, each straight query sees its own floor and agents on separate floors exert no avoidance pressure on one another
- **AND** a cross-floor target remains unreachable until a compatible connection exists, including at zero horizontal distance

#### Scenario: Stairs and one-way lifts

- **WHEN** a route uses a stair and a directed lift with vertically aligned landings
- **THEN** cell routes, world routes and flow fields agree on the reachable direction, and the path preserves both landings and the crossing cost
- **AND** a cost limit can end a walk before a crossing but cannot split the crossing or report arrival on a different floor

### Requirement: Restorable floor transitions

The system SHALL keep current, destination and crossing floors with the corresponding movement and search state. A manual traversal SHALL change the agent's floor upon completion. Disabling or removing a required passage SHALL revoke the affected route before further traversal. A checkpoint SHALL restore edits, partial work and movement decisions under the same fixed-step budgets.

#### Scenario: A crossing is interrupted

- **WHEN** an agent is waiting on a manual crossing and its link closes, its exit becomes blocked or the owner stops the agent
- **THEN** the agent remains on the departure floor, and later movement requires a valid route from that floor

#### Scenario: Restore a working building

- **WHEN** a door changes during a sliced search, an upper slab is removed, or a checkpoint resumes midway through manual traversal in a new world
- **THEN** edits affect the selected floors and crossings, and identical subsequent inputs yield the same route decisions, arrival steps and simulation hashes after restore

### Requirement: Finite grid bounds after tile edits

A finite tile-derived grid SHALL retain its logical identity and world alignment while updating origin, covered cells, area, cost and clearance. A changed footprint SHALL invalidate affected cached and pending paths before delivery.

#### Scenario: Reach the third floor cell

- **WHEN** two adjacent 16-unit walkable cells gain a third equal-cost cell on the right and the edit commits
- **THEN** the grid spans three cells, the new cell has area 1 and the first-to-third route costs 32 just as on initial load

#### Scenario: Shrink under a queued search

- **WHEN** a queued destination disappears, the grid empties and a new floor starts to the left of its old origin
- **THEN** no route crosses removed cells, the empty state reports no route and fresh paths use the new world coordinates

#### Scenario: Change a door inside existing bounds

- **WHEN** one interior doorway closes while a disjoint region is loaded
- **THEN** affected agents honor the new clearance and diagnostics show no full grid rebuild or reload of untouched chunks

#### Scenario: Replace or retire an area definition

- **WHEN** the active tile set changes the cost of area 1 from 1 to 3 under the same map handle and its layer subsequently leaves navigation
- **THEN** the three-cell path costs 96 and then 32 with default settings, cached fields follow both changes, and each game-defined field takes precedence over terrain and configured defaults across restore

#### Scenario: Leave an endless grid without a focus

- **WHEN** an endless layer replaces finite ground without a focus or loses its last focus during update
- **THEN** the committed grid has one blocked cell and restores the focused window when replay returns to the focused checkpoint

### Requirement: Bounded continuation of spatial agent routes

A spatial agent SHALL be able to follow a proven route longer than its active steering window while retaining its original destination, floor and motion owner. Continuation SHALL respect configured work and storage budgets, preserve complete directed crossings, and distinguish interim progress from final arrival, partial results, exhaustion and disconnection.

#### Scenario: Continue through a crossing

- **WHEN** an agent follows a 96-polygon route with 32 active entries and a directed crossing straddles the first window boundary
- **THEN** the agent traverses the crossing once with both endpoints, remains on valid surfaces, stays within the active limit and reports arrival only on the requested final floor

#### Scenario: Pause or replace a route

- **WHEN** a checkpoint taken during refill resumes with cold caches and a remaining link closes or the goal changes
- **THEN** work order, step hashes and progress match the equivalent uninterrupted run, and no withdrawn segment issues movement even if it previously finished searching

#### Scenario: Distinguish limits from arrival

- **WHEN** the next window is pending, a hard storage budget prevents a legal continuation or the final floor is actually disconnected in separate runs
- **THEN** pending work uses only the verified prefix, hard exhaustion names the constrained resource and stops safely, and only proven disconnection reports unreachable
- **AND** ordinary fixed-capacity route queries still report their capacity limit when asked for an oversized result

### Requirement: Cheapest reachable graph goal

A point graph SHALL find a minimum-cost path from one start to any listed goal in one search, including both endpoints. Each directed step costs its Euclidean length times the destination's weight for this query. Weights default to one. Positive infinity closes a point to entry. The start wins if listed. Other equal-cost goals SHALL resolve to the lowest point index regardless of input order.

#### Scenario: Change the available stations

- **WHEN** a nearby station costs more to reach than a farther station, then an actor reserves the farther station and later releases it
- **THEN** successive queries on the same graph choose the farther, nearer and farther station respectively, following the current weights and edge directions

#### Scenario: Keep a fixed route for one destination

- **WHEN** the list contains a single point index, possibly repeated, and several paths have the same cost
- **THEN** the result follows the same path as a direct query to that point

#### Scenario: Resolve equal route costs

- **WHEN** the cheapest goals tie and the lower index is reachable through a zero-length edge from the other goal
- **THEN** the path reaches the lower index even if the list is reversed or contains duplicates

#### Scenario: Stay in place or report no route

- **WHEN** the start is a goal, including when closed to entry
- **THEN** the route contains only the start
- **AND** a query with no goals or no reachable goal returns `null`

#### Scenario: Diagnose invalid input

- **WHEN** the caller supplies an invalid start or goal index, or an evaluated point weight fails the minimum of one
- **THEN** the error identifies the invalid index or weighted point and the next valid query uses only its own inputs
