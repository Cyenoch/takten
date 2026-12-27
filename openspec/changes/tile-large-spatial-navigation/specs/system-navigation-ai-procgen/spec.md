## ADDED Requirements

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
