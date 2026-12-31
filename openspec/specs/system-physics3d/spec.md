# system-physics3d Specification

## Purpose

Give Takten games repeatable 3D movement, contact and collision queries in the simulation World, including games that run without a display.

## Requirements

### Requirement: Scoped 3D simulation

A game SHALL opt into a 3D physics service independently of rendering and 2D physics. Configuration and inspection SHALL be device-free. Each running App SHALL own its simulation and advance it once per enabled fixed step, including any internal subdivisions. Startup failure, cancellation and disposal SHALL release acquired resources.

#### Scenario: Interleaved Apps

- **WHEN** two builders reuse one backend selection with different entity limits, then build concurrently, step in different orders, rewind one App and close it
- **THEN** each App matches its isolated baseline, the survivor can continue to query and step, and equal entity numbers in other Worlds have no effect

#### Scenario: A paused or cancelled game

- **WHEN** a game repaints while paused, executes one single step and repaints again
- **THEN** physics advances exactly once and disabling display for the same simulation layout, data and inputs preserves step hashes and ordered events
- **AND** cancellation during startup leaves no running simulation or late publication into the closed App

### Requirement: Rigid body motion

Fixed, dynamic and position-driven kinematic bodies SHALL support independent translation and quaternion rotation in metres, seconds and radians. Dynamic bodies SHALL respond to gravity, density, damping, locked axes, forces, torques and impulses, report velocities and sleep state, and support continuous collision detection for fast motion.

#### Scenario: Wake and apply a force

- **WHEN** one off-centre impulse is applied to a sleeping dynamic box and a separate force is requested for one step
- **THEN** the box wakes, changes linear and angular velocity along unlocked axes, consumes each request once and does not retain that force on the next step

#### Scenario: Continuous collision with a moving body

- **WHEN** a fast sphere with continuous detection enabled would cross a thin dynamic target in one step
- **THEN** it stops or deflects on the incident side and the impact is observable through contact data

#### Scenario: Platform target

- **WHEN** a kinematic platform is given a new position and orientation with a dynamic box resting on it
- **THEN** the platform reaches the target over the step and transfers motion through contact while the fixed floor stays in place

### Requirement: Physical shapes and filtering

The system SHALL support boxes, spheres, Y-axis capsules and cylinders, convex hulls, fixed heightfields and fixed indexed triangle surfaces. A body can own several individually identifiable colliders with local poses, friction, restitution, density and sensor status. Both sides' 16-bit memberships and masks SHALL admit a pair before it can interact. Sensors SHALL contribute neither mass nor response.

#### Scenario: A trigger on a compound body

- **WHEN** a crate has an offset sensor and two solid children, and a second body enters the sensor before touching one solid
- **THEN** only the sensor reports entry at first, the crate's mass is independent of that sensor, and the later contact identifies the exact solid and both owning bodies

#### Scenario: Mutual filtering

- **WHEN** only one side of an overlapping pair admits the other's highest membership bit and the other side subsequently admits it
- **THEN** the first commit reports no interaction and the next reports the newly admitted pair once

#### Scenario: Collision geometry has its own identity

- **WHEN** a convex body rolls onto an indexed fixed ramp while its visual model is hidden, replaced or absent
- **THEN** the same ramp faces support the body and the same physical poses, collision results and event transitions are produced
- **AND** changing only presentation data preserves the complete simulation hash

#### Scenario: Asymmetric terrain

- **WHEN** an author defines an eight-by-four cell heightfield with different slopes along X and Z, then queries two distinct vertices before and after restoring
- **THEN** the hits have the authored heights along the correct axes on both sides of the restore

### Requirement: Constrained bodies

Games SHALL connect two distinct bodies with fixed, spherical, revolute or prismatic joints using local anchors and the relevant frames or axes. Revolute and prismatic joints SHALL support travel limits and driven motion. Removing an endpoint SHALL retire its constraint before the next solve.

#### Scenario: Door and slider

- **WHEN** a motor drives a door and a sliding latch past their configured limits, while a fixed attachment and a ball joint follow the door
- **THEN** both drives stop within the documented solver tolerance, each anchor stays connected and the ball joint permits free rotation

#### Scenario: Recycled endpoint

- **WHEN** an endpoint is destroyed and another body reuses its slot
- **THEN** the new body receives no force from the retired joint and the other endpoint continues independently

### Requirement: Character placement and input

A new or teleported kinematic capsule SHALL commit placement before moving. Accepted one-shot displacements SHALL accumulate until one eligible motion commit. The last continuous velocity target for each step SHALL apply only to that step. Results SHALL identify both contributions.

#### Scenario: Spawn beside a wall

- **WHEN** a character spawns next to a wall, receives a one-shot move through it before its first commit and receives zero velocity on the next step
- **THEN** the placement step reports pending movement and the first eligible motion uses the committed wall, stops at the configured skin and consumes the request once

#### Scenario: Opposing input after teleport

- **WHEN** a teleport places a character in open space with +0.6 m pending, and the next step requests −0.1 m once and a velocity contributing −0.2 m
- **THEN** the first eligible motion combines the inputs into +0.3 m within solver precision, with zero residual request on the following idle step
- **AND** restoring the placement checkpoint reproduces the same contributions and result

### Requirement: Character movement

A kinematic capsule SHALL resolve desired displacement against the preceding committed collision scene, slide along walls, respect climb and slide angles, step over eligible obstacles and optionally snap to ground. Results SHALL separate requested and realized support motion, achieved movement, grounded state, supporting collider and blocking normals. A character SHALL be able to push a dynamic body once per step.

#### Scenario: Walk, climb and jump

- **WHEN** the character moves diagonally into a wall, climbs a low step, reaches a steep slope and then jumps beneath a ceiling
- **THEN** tangential motion survives, the step succeeds within its height and width limits, the steep slope blocks ascent, and the ceiling limits upward motion without reporting ground

#### Scenario: Moving support

- **WHEN** a platform translates, stops, reverses, rotates and descends beneath a grounded character, then carries it towards a wall
- **THEN** each unobstructed step applies the current support point's displacement exactly once, a stop adds zero motion and the wall clips actual travel at the skin
- **AND** switching support, jumping, removing the platform and rewinding each respect the current supporting lifetime

#### Scenario: Push a dynamic crate

- **WHEN** a character with a configured mass walks into a compound dynamic crate during a subdivided step
- **THEN** the controller stops at its skin, the crate receives one push at the blocking point for that character and step, and restoring the previous step reproduces the motion

### Requirement: Queries at a committed step

Ray, overlap, sweep, obstruction and active-pair queries SHALL be read-only. They SHALL use and identify the latest completed physics step. Before the first commit they SHALL report an uninitialized scene. Full and reusable results SHALL share layer, sensor and self exclusions, full body and collider identities, travel in world units, defined surface normals and distance ties ordered by full collider identity.

#### Scenario: Before and after a commit

- **WHEN** an update queues creation, teleport and removal and queries before and after physics
- **THEN** the earlier query describes the previous step with its original identities and the later one describes all three changes together
- **AND** an old collider id never resolves to a replacement occupying the same slot

#### Scenario: Equidistant shapes

- **WHEN** a ray and sphere sweep encounter two colliders at the same distance with a sensor in front and self excluded
- **THEN** sensor inclusion controls the first hit, the tie resolves in full collider id order, and overlap results use the same filtering and identity order

#### Scenario: Start inside a solid

- **WHEN** a solid ray starts inside a shape or a sweep starts in penetration
- **THEN** travel is zero, the result distinguishes initial overlap from an entry hit, and any undefined normal is explicitly absent

#### Scenario: Reuse a result after penetration and a miss

- **WHEN** a caller uses the same first-hit buffer for a surface hit, an initial overlap and then a miss
- **THEN** penetration reports zero distance and zero vectors marked as initial overlap, and the miss returns false with empty identities, cleared flags and zero scalar and vector values
- **AND** the full-result form continues to omit undefined surface witnesses

#### Scenario: Compare nearest and any against all hits

- **WHEN** a seeded run varies non-unit directions, compound children, the highest layer bit, sensors, exclusions, exact ties and recycled slots before and after restore
- **THEN** first hits match the first eligible full result and obstruction agrees with the presence of an eligible ray hit, including a nearer rejected candidate
- **AND** edit preview sees the edited scene while game queries see only committed geometry

### Requirement: Ordered collision transitions

The simulation SHALL expose current solid contacts and sensor pairs and emit begin, end, enter and exit transitions exactly once per pair state change at each solved subdivision. Events SHALL be ordered by subdivision, exit before entry, pair identity and kind. Contact information SHALL include an oriented normal and measured impulse when available. Closing a pair SHALL preserve the original lifetimes.

#### Scenario: Cross a sensor within a step

- **WHEN** a body enters a sensor on one subdivision and exits on a later subdivision of the same step
- **THEN** gameplay receives one entry and one exit in that order and the committed active set excludes the pair

#### Scenario: Remove, replace and filter

- **WHEN** one touching child is removed, another is filtered out and a replacement enters contact in the same step
- **THEN** the old pairs each end once before the replacement begins, other contacts persist and rewinding reproduces the ordered stream

### Requirement: Complete and bounded physics state

A committed state SHALL preserve all data needed for identical future motion, identities, pending input, queries and ordered events. An invalid input, solver failure or exhausted capacity SHALL identify the failed operation and prevent publication of a partial physics result. Inspection SHALL expose current state bytes, configured capacity and live body, collider and joint counts.

#### Scenario: A constraint under load

- **WHEN** a snapshot with a driven hinge, sleeping bodies, a sensor pair, active contacts and pending movement is restored into a fresh App or over a different history
- **THEN** immediate queries agree and every subsequent step reproduces the uninterrupted poses, hashes, constraint response and event order

#### Scenario: State exceeds capacity

- **WHEN** the next result would exceed the configured physics image capacity
- **THEN** the failure reports the step, required and available bytes, publishes no partial poses, events or query result, and a valid earlier checkpoint can be restored

#### Scenario: Repeated restore and disposal

- **WHEN** identical checkpoints are restored thousands of times interleaved with queries and App disposal
- **THEN** live solver resources return to the baseline for the surviving Apps and memory use stabilizes after warm-up

### Requirement: Live motion and collision policy

The simulation SHALL discard locked components of dynamic velocity at creation and when locks take effect, publish zero motion for fixed bodies with velocity data, and wake sleeping dynamic bodies affected by a change in world gravity. Joint collision policy SHALL apply to existing solid contacts in the same step as the edit.

#### Scenario: Lock existing motion

- **WHEN** a moving box locks translation along X and rotation about Y, then unlocks both
- **THEN** the locked components stop before integration, free motion continues and unlocking restores no discarded momentum

#### Scenario: Reactivate a fixed body

- **WHEN** a moving body spends a step fixed and returns to dynamic with or without a simultaneous sleep policy edit
- **THEN** the fixed step reports zero velocity and the previous dynamic velocity stays discarded

#### Scenario: Change gravity after sleep

- **WHEN** a stationary dynamic body sleeps in zero gravity and the game enables gravity
- **THEN** an affected body falls immediately and restoring the checkpoint before the change reproduces the motion

#### Scenario: Disable contact under load

- **WHEN** a sliding joint disables contact between touching bodies and later permits it again while they overlap
- **THEN** the pair stops opposing motion and emits one end, then resumes contact with one begin, preserving unrelated pairs and the event sequence across restore

### Requirement: One locomotion owner per capsule

A character motor SHALL accept one selected world-space planar velocity intent per step, bounded acceleration and braking, fixed-step gravity, a jump request and additive one-shot displacements. It SHALL resolve these once before physics. Conflicting controllers or competing direct motion writes SHALL identify the body and writers before solving. Controller-only characters SHALL retain their existing low-level input rules.

#### Scenario: Independent contributions

- **WHEN** a motor requests 3 m/s along X at 60 Hz with unrestricted acceleration and receives two 0.1 m displacements in an unobstructed step with four subdivisions
- **THEN** the relative X displacement is 0.25 m within solver tolerance, the next step with immediate braking and no input adds zero X and each hit body receives at most one push

#### Scenario: Two locomotion sources

- **WHEN** manual control takes ownership from navigation as a pending route completes
- **THEN** only the selected intent reaches the capsule, the previous owner cannot stop the new one, and an additional direct velocity write reports a conflict before publishing motion

### Requirement: Step-based takeoff and landing

The motor SHALL expose placement, supported, rising and falling states. It SHALL retain jump intent and allow takeoff after support loss for explicitly configured numbers of eligible steps, consume each accepted jump once, stop upward velocity on a blocking ceiling and clear downward velocity on landing. Placement, teleport and paused repaints SHALL respect these lifetimes.

#### Scenario: Last eligible jump

- **WHEN** the character leaves a ledge with two steps of grace and requests a jump on the second eligible step or on the third in a separate run
- **THEN** only the first run takes off, the supporting point stops contributing on takeoff and replay across the edge produces the same result

#### Scenario: Buffered landing and a low ceiling

- **WHEN** a jump is queued just before landing, the game holds for many frames, advances one eligible step and the character then hits a ceiling
- **THEN** the request survives the hold, fires once on the first eligible grounded step, and the next vertical integration starts at zero upward speed

#### Scenario: Respawn in midair

- **WHEN** a falling actor teleports with a buffered jump, a former support and an already accepted displacement
- **THEN** placement discards old support and jump windows, applies the chosen velocity policy and retains the displacement once for the next eligible move

### Requirement: Support-relative character results

After each commit the motor SHALL report requested and achieved motion, requested and realized carry, support identity, contact constraints, relative velocity and takeoff or landing transitions. Relative travel SHALL equal achieved travel less realized carry. Results and all pending decisions SHALL survive restore and late join.

#### Scenario: Idle on a turning lift

- **WHEN** a stationary rider is carried around a pivot, clipped by a wall, transferred to another deck and restored mid-ride
- **THEN** the free and clipped ride contribute zero walking speed, the support change carries only from the next step, and the restored results and transitions agree with uninterrupted motion

#### Scenario: Support disappears

- **WHEN** a descending platform is deleted, its slot is reused and the character lands on the floor
- **THEN** the old support contributes no further carry, one landing identifies the floor and the replacement cannot inherit the prior anchor

### Requirement: Compound collider synchronization across edits

The backend SHALL resolve each child shape from its current full identity, owning body, collider configuration and spatial ancestry on the next physics step. It MAY reuse an equivalent previously validated frame. Reuse SHALL preserve the first-step behavior after restoration and the validation of the body's current type, child scale and character collider count.

#### Scenario: Local pose changed after a commit

- **WHEN** a game writes a child transform column directly and saves a checkpoint before stepping
- **THEN** queries still see the committed pose before the step and see the edit on the next step, including after restoring that checkpoint

#### Scenario: A character's second shape becomes solid

- **WHEN** a character with a solid capsule and a child sensor changes the sensor to a solid
- **THEN** the next step rejects the ambiguous character and restoring the earlier valid checkpoint permits movement again

### Requirement: Numeric surface identity

Each collider SHALL store an authored unsigned 16-bit surface tag defaulting to zero. Ray and sweep hits SHALL report the tag of the selected collider from the queried scene, including initial overlaps. Reusable outputs SHALL clear it on a miss. Committed controllers, their motion results and static motor samples SHALL report the supporting collider tag when grounded and zero in the air. Arena restoration SHALL restore these observations at the same boundary.

#### Scenario: Edit a child shape

- **WHEN** a child collider tag changes after a step
- **THEN** committed hits keep the prior tag until the next commit, while an authored preview reports the edited value

#### Scenario: Transfer and lose support

- **WHEN** a grounded controller moves onto another tagged shape, lifts off and restores a grounded snapshot
- **THEN** its ground tag follows the support, clears on departure and returns to the saved value on restore

### Requirement: Physical continuity across local storage modes

Every restorable tick SHALL contain the complete physical image, including sleeping and constrained bodies, pending movement, contact and sensor pairs and handle mappings. Both history modes SHALL preserve the distinction between rejection before replacement and failure after replacement.

#### Scenario: Restore a sleeping body and an active sensor

- **WHEN** a shared-history checkpoint is loaded into a fresh App and the same tick is restored over another contact history in full storage
- **THEN** immediate queries match without stepping and the next wake, constraint response, collision transitions and hashes agree with uninterrupted playback

#### Scenario: Reject before publication or fault afterwards

- **WHEN** the solver rejects a damaged candidate before publication or an observer fails after publication
- **THEN** rejection preserves the old solver, restore count, future ticks and query results, while observer failure leaves the new history selected and forces recovery before simulation continues

### Requirement: Named fixed compound geometry

A named fixed compound SHALL contain a nonempty ordered list of boxes and Y-axis cylinders with positive dimensions, local centres and unit quaternion rotations. Catalog identity SHALL include the ordered float32 definitions. The collider, build surface and editor inspection SHALL apply the part's local pose once inside the collider frame.

#### Scenario: Rotate a building with a sloped roof and a post

- **WHEN** a scene places a rotated child collider with a local offset, an independently tilted box and a cylinder under a fixed body
- **THEN** rays and the transformed surface locate both parts at their composed poses and pass through the gap between them

#### Scenario: Validate and retain a catalog

- **WHEN** a caller mutates the source parts after catalog creation or an editor replaces a separate baked shape
- **THEN** the committed compound retains its original parts and identity
- **AND** changing a part's order, kind, pose or dimensions in a new catalog changes its physical fingerprint

#### Scenario: Reject an invalid compound

- **WHEN** a compound is empty, nested, contains invalid positions, dimensions or rotations, or is placed on a moving body
- **THEN** validation reports the affected shape and offending part or the invalid body placement before publication

### Requirement: One identity for fixed compound interactions

Every part of a fixed compound SHALL share its collider and body identities, surface, material, filtering and sensor policy. A compound SHALL participate in the same committed queries, character motion, prediction, contacts and complete restorable state as individual fixed shapes.

#### Scenario: Interact across parts

- **WHEN** a filtered ray, sweep or overlap touches a compound with multiple eligible parts
- **THEN** the result identifies the compound once and the closest hit uses the struck part's geometry and the common surface
- **AND** sensor inclusion and exclusion apply to all parts together

#### Scenario: Restore a changed scene

- **WHEN** a character approaches a compound, the group is replaced or removed, and the original state is restored
- **THEN** immediate queries and subsequent movement, contacts and state hashes reproduce uninterrupted execution
- **AND** a new prediction binding agrees with authoritative motion and earlier bindings are stale

#### Scenario: Land on a rotated box at rest

- **WHEN** an upright falling motor stops within the support tolerance of a walkable box top, individually or in a compound
- **THEN** the solved step reports the supporting collider and surface, clears the falling speed and reports one landing
- **AND** prediction and restored replay agree while standing and jumping away
- **AND** a nearby wall, an unwalkable slope or a gap outside the support tolerance cannot ground the motor
- **AND** a closer side wall in the same compound cannot obscure the level floor under the cap

#### Scenario: Move across a level floor with ground snapping enabled

- **WHEN** a supported upright capsule moves horizontally over a box top or a level part of a compound while its lower cap is already within the configured skin
- **THEN** ground snapping keeps the capsule above the floor and reports the realized travel consistently in prediction, authority and replay
- **AND** a grazing deflection within snap reach keeps the feet on the walkable surface without preventing a real step up or a jump
- **AND** an upward step onto a higher box cannot snap through it to the lower adjacent floor
- **AND** changing height under a ceiling preserves the foot position when permitted
- **AND** moving onto a lower walkable surface within reach still permits downward snapping
- **AND** a supported upright capsule crossing a clear level passage retains its horizontal speed when grazing the floor
- **AND** a wall, stair, or projecting ceiling in the path still clips or redirects movement, including when grouped with the floor

#### Scenario: Follow a continuous downhill box face

- **WHEN** an upright supported capsule moves down a walkable box face and the new contact lies on the finite face within snap reach
- **THEN** the motor maintains its configured normal separation and support without spurious airborne or landing transitions
- **AND** prediction, authoritative movement and restored replay agree on the supporting surface and displacement
- **AND** a grazing contact cannot launch the capsule when its horizontal request separates from that slope and the rest of the path is clear
- **AND** another solid in the path still blocks motion, even when it shares the support body
- **AND** a jump, the end of the face or a drop beyond the permitted reach cannot gain support from an extrapolated plane

#### Scenario: Vary horizontal speed beside a solid

- **WHEN** supported characters accelerate or turn against a wall after their shapes and public queries are warm
- **THEN** varying the requested velocity within the warmed size ranges requires no new native shapes and leaves the prepared public query allocations unchanged
- **AND** true blockers retain their identity and normals while a clear passage reports no blocking contact from a discarded grazing deflection
- **AND** prediction and restored replay agree with the committed motion

#### Scenario: Rebuild a fixed index after a dynamic edit

- **WHEN** a dynamic actor on another collision layer is replaced and a fixed query index is rebuilt
- **THEN** the committed shapes, transforms and contacts determine the same movement and replay bytes with or without local prediction

#### Scenario: Preserve eligibility across layer edits

- **WHEN** a non-interacting actor changes layers, is replaced or becomes a sensor while a character moves
- **THEN** the motion and canonical snapshots agree with a freshly rebuilt world
- **AND** changing a matching solid or the character's own capsule takes effect at the next committed boundary, including after a restore
- **AND** movement and removals continue to mark the affected layers for historical queries

### Requirement: Fixed terrain and compound ray coverage

Ray queries SHALL use the authored surface up to and including the requested distance. Every heightfield SHALL keep its exact cell count, footprint, diagonal and sample heights for play, motion and replay. Derived query data SHALL share the source collider's identity and committed pose, and SHALL be released with its owner.

#### Scenario: Cast on an interior grid line

- **WHEN** a vertical or oblique ray intersects a 500 by 500 cell heightfield along a four metre grid line
- **THEN** occlusion, first hit and all hits agree on the intersection before and after restore
- **AND** the reported world point and normal follow the same samples and pose as the authored field

#### Scenario: Cast close to either side of a grid line

- **WHEN** a ray crosses a heightfield a representable coordinate away from a grid line, including power-of-two and rectangular fields
- **THEN** every ray entry point reports the first eligible crossing, including for vertical, horizontal, diagonal and reverse approaches
- **AND** the incident face determines the normal without moving the ray to the neighboring face
- **AND** restoring the world reproduces the same hit identity, distance and normal

#### Scenario: Reject an intersection beyond an edge

- **WHEN** a ray touches a terrain edge or corner from outside, crosses the footprint or ends before reaching the surface
- **THEN** only intersections inside both the original footprint and the ray interval are eligible
- **AND** physical bodies continue to rest on the original terrain

#### Scenario: Start on the terrain surface

- **WHEN** a ray starts on the interior of a terrain face
- **THEN** an inward direction reports an entry at zero distance with its face normal
- **AND** a departing or tangential ray keeps searching for the next crossing without reporting the starting face as a solid overlap

#### Scenario: Select a compound at the end of a ray

- **WHEN** multiple eligible compounds touch the same ray exactly at its maximum distance
- **THEN** all hits include them in collider identity order and the nearest query selects the first identity

### Requirement: Sphere contacts with finite heightfields

A sphere query SHALL respect the radius and the first contact with the finite, posed heightfield triangles. The first-hit and all-hit sweep APIs SHALL agree on world travel, terrain witness and normal across restored worlds and edited occurrences. An initial intersection SHALL follow the overlap contract. Existing query filters, ordered ties, reusable buffers and solver image ownership SHALL apply.

#### Scenario: Sweep a small sphere onto a remote slope

- **WHEN** a sphere of radius 0.03 m travels down toward a sloped cell hundreds of metres from the terrain origin
- **THEN** both sweep APIs report the first surface contact at the distance implied by the radius and slope
- **AND** a shorter sweep stops before the contact and a sweep ending at contact includes it

#### Scenario: Cross several cells, a ridge or an outside corner

- **WHEN** a horizontal or oblique sweep first touches an interior face, shared edge or exposed vertex, including a contact where the centre stays outside the grid
- **THEN** the witness lies on that feature and the normal points from the feature toward the sphere centre
- **AND** a path clearing the finite terrain by more than the radius misses

#### Scenario: Distinguish overlap from a motor's contact margin

- **WHEN** a sphere starts intersecting the surface
- **THEN** the public sweep reports an initial overlap at zero with the same eligibility as an overlap query
- **AND** a motor cap within its configured margin detects approaching support while allowing separation

#### Scenario: Replay terrain support

- **WHEN** a local predictor and the authoritative motor probe the same terrain with the same capsule, skin and inputs
- **THEN** they agree on support, pose and motion across placement, simulation, restoration and replay
- **AND** read-only queries preserve the world hash and solver image

### Requirement: Shared terrain across changing contacts

The 3D solver SHALL expose a complete, checksummed image at every committed step. Paged history SHALL retain the savings from identical terrain even when sensor contacts change the length of an image. Each capture SHALL fit the same physics capacity as the full aligned payload and remain independently restorable.

#### Scenario: A moving body repeatedly enters and leaves a sensor above fixed terrain

- **WHEN** a simulation retains 60 successive captures over a static 256 by 256, 309 by 335 or 416 by 416 cell heightfield while a body alternates between touching and leaving a sensor
- **THEN** the difference between logical bytes and peak paged storage covers at least 59 copies of the height samples
- **AND** restoring the previous tick immediately restores the sensor pair and replaying the next step reproduces its original state hash

#### Scenario: Read an incompatible image

- **WHEN** a caller supplies a checkpoint from an earlier solver image layout
- **THEN** restore rejects it before publishing any state and preserves the live contacts and pending inputs

### Requirement: Consistent query precision at geometric boundaries

Complete and reusable query forms SHALL use the same intersection result for each eligible collider. Equal travel distances SHALL prefer initial overlap at zero, then the lower full collider identity. A terrain ray starting on a seam SHALL resolve departure and entry against the face it travels into.

#### Scenario: Equal travel across shape families

- **WHEN** a sphere sweep reaches a ball and a capsule or terrain at equal float32 travel
- **THEN** the first hit and first list entry agree on identity, travel, surface and defined witnesses, including at the query endpoint and after restore
- **AND** a strictly nearer hit wins independently of the collider identities

#### Scenario: Start on a ridge

- **WHEN** a ray leaves a grid line or triangle diagonal above the outgoing slope
- **THEN** the opposite face produces no hit or obstruction at zero distance
- **AND** a ray entering the outgoing slope reports that face's normal at zero travel

### Requirement: Tagged spatial contacts

A finite segment against authored box and capsule volumes SHALL resolve the nearest contact in world metres. A surface entry SHALL include the struck part, material, world position and unit outward normal. The segment includes both ends. Equal distances SHALL preserve declaration order. A miss SHALL have no result. An initial overlap SHALL identify the solid at zero travel without inventing a surface witness.

#### Scenario: Trace across differently transformed parts

- **WHEN** a segment crosses the arm of a scaled actor before a rotated panel and a second segment passes through an opening
- **THEN** the first result identifies the arm and its material with the world point and transformed normal, while the second segment misses
- **AND** repeating those queries after restoration produces the same observations without advancing the world

#### Scenario: Endpoints and overlapping origins

- **WHEN** a segment ends on coincident faces, starts inside a capsule or ends just short of a face
- **THEN** the endpoint selects the first declared face, the overlap reports zero travel without a point or normal and the shorter segment misses

### Requirement: Committed contact ownership

Games SHALL be able to retain a surface contact from a committed cast using its complete collider identity and numeric surface. The retained vectors SHALL remain stable after reuse of the solver's output storage.

#### Scenario: Reuse a first-hit buffer

- **WHEN** a ray hits a tagged child collider and the caller keeps the contact before reusing the buffer for a miss and an initial overlap
- **THEN** the first contact preserves the child identity, material, point and normal and neither later result presents an entry witness

### Requirement: Historical capsule intersections and static obstruction

An authoritative historical ray SHALL combine a finite world-space ray against upright capsules with the current committed static blocker distance. It SHALL exclude the shooter, sensors and current actor proxies from the blocker query. The closest eligible target strictly before cover SHALL win, with equal target distances ordered by stable network identity. Sampling SHALL leave live physics untouched.

#### Scenario: Compare analytic and committed intersections

- **WHEN** rays start inside, run parallel to the axis, graze either cap or the cylinder, meet its seam or stop just short of a stationary capsule
- **THEN** results agree with a stationary physical reference within the declared numerical tolerance, inside starts have distance zero, tangencies give one finite distance and a short ray misses

#### Scenario: Resolve equal distances and moving targets

- **WHEN** two historical targets enter the ray at the same distance, a present-day actor overlaps the shooter and a static wall is first level with the targets and then farther away
- **THEN** the wall wins the first query and the smaller eligible network ID wins the second in either insertion order
- **AND** the present-day actor contributes no false obstruction and the live scene, contacts and step hash are intact

#### Scenario: Change the blocking geometry

- **WHEN** a required blocker moves or its physical revision changes during the retained interval
- **THEN** the affected ray loses historical eligibility and the caller receives a recorded reason for a current-time decision

#### Scenario: Recheck life for a burst

- **WHEN** two rays share a historical sample and the first eliminates the nearest target before the second is resolved
- **THEN** the second can hit a farther eligible target before cover, independent of which actors the shooter receives in replication

### Requirement: Predictable capsule posture and supporting plane

A static character motor SHALL provide the selected support normal and achieved velocity and accept a bounded change to capsule height about a fixed foot position. Authority and prediction SHALL check clearance before expansion, preserve valid support and reject blocked expansion without losing movement or consuming an extra step. The selected dimensions and support facts SHALL survive restore.

#### Scenario: Traverse low clearance on a slope

- **WHEN** a capsule shortens on a ramp, passes below a beam and requests its original height under and then beyond the beam
- **THEN** the foot remains on the ramp, the first expansion is blocked, the second succeeds and live and checkpointed runs agree on height, support normal, achieved displacement and contact order

#### Scenario: Restore beneath a ceiling

- **WHEN** a motion checkpoint with reduced height and a pending expansion is replayed after a wall collision
- **THEN** no pose penetrates a solid or gains a duplicate launch, and the same eligible step restores full height in both runs

### Requirement: Predicted velocity control and motor handoff

A static capsule predictor SHALL accept a selected world-space velocity in three axes, constrain it against the same committed fixed geometry as live controller motion, and report achieved displacement, support, normals and first contact. A switch to motor intent SHALL retain the solved pose and consume exactly one motion command per step.

#### Scenario: Approach a high surface

- **WHEN** a capsule descends at varying velocities toward a platform above lower ground and a second run crosses the platform edge before contact
- **THEN** read-only downward queries and predicted motion agree with live motion on first valid support, travel and contact step, and neither run crosses a blocking surface

#### Scenario: Change owner on support

- **WHEN** a controller yields to motor input after supported contact and the same suffix repeats from a pre-contact checkpoint
- **THEN** the next grounded command advances once from the solved pose, old vertical intent is spent, and replay has identical ownership and contact transitions

### Requirement: Checkpointed jump input against static geometry

An opted-in static character prediction SHALL accept jump input and reproduce the authoritative motor's press, release, buffer, support grace, takeoff, contact and landing decisions from a committed checkpoint. It SHALL preserve configured planar carry and launch policy, count eligible simulation steps only and leave live bodies, queries and events untouched.

#### Scenario: Compare the last legal takeoff

- **WHEN** a moving capsule leaves a ledge with two grace steps and replays an input suffix from the ledge with a jump on the second or third eligible step
- **THEN** authority and prediction launch only in the second-step run, carry the configured horizontal velocity and agree on phase, contact and jump consumption for every step

#### Scenario: Resume a held or released request

- **WHEN** a checkpoint contains a press buffered just before landing and the user holds it across a pause and then releases under a low ceiling
- **THEN** replay launches once on the same eligible step, applies the release limit once, cancels upward speed at contact and lands on the same step as the authoritative motor
- **AND** repeated prediction from that checkpoint produces identical outputs without changing the live scene

#### Scenario: Replace the motion source

- **WHEN** a teleport, geometry replacement or restore invalidates a predictor with a pending jump
- **THEN** a stale advance fails before publication, and a newly bound predictor follows the replacement checkpoint's placement and jump state exclusively

#### Scenario: Retain bounded prediction cost

- **WHEN** a warmed static profile replays repeated twelve-command sequences containing jumps on its declared qualification device
- **THEN** p95 cost stays at or below 1 ms and p99 at or below 2 ms, p99 position error stays within one centimetre of the corresponding live motion and all discrete decisions agree

### Requirement: Bounded reusable overlap output

Overlap queries SHALL report the complete required count and write the prefix ordered by full collider ID into caller-owned columns. An insufficient destination SHALL report overflow. Internal candidate limits SHALL preserve the full eligible set. Authoritative consumers SHALL resolve overflow before publishing decisions.

#### Scenario: Supply zero, short and exact buffers

- **WHEN** five eligible colliders arrive in arbitrary order and the caller supplies capacity zero, then two, then five
- **THEN** the required count is five each time, written counts are zero, two and five, only the last result is complete and each prefix agrees with the ordered full query

#### Scenario: Exhaust candidate scratch

- **WHEN** the broad phase exceeds its scratch capacity and the nearest eligible collider arrives in the final group
- **THEN** the measured fallback preserves the nearest hit and every matching overlap, and the caller can retry on the same boundary without advancing physics

### Requirement: Query allocation and step evidence

Warmed reusable queries SHALL allocate no transient caller, engine or native query storage for prepared inputs. Reports SHALL count allocations and native result wrappers separately, and distinguish query candidates, exact tests and early exits from synchronization, motor work, solving and image capture. Missing native evidence SHALL block a zero-allocation verdict.

#### Scenario: Exercise hits, misses and cancellation

- **WHEN** each reusable operation runs 10,000 warmed hits and 10,000 misses on prepared inputs, then the App closes
- **THEN** measured temporary allocation counts on both sides are zero, native live resources return to baseline and a filtered obstruction stops exact tests at the first eligible hit
- **AND** a flat heap with positive wrapper counts or unavailable native counters fails allocation qualification

#### Scenario: Measure a complete physics step

- **WHEN** five warmed 900-step runs of the 32-unit seed 42 trace include sleeping bodies, commands, contact changes and checkpoint restores
- **THEN** median run mean physics time is at most 0.70 ms and median run p95 at most 1.10 ms with identical images, poses, ordered transitions and hashes
- **AND** reducing image capacity one byte below the required size reports the deficit, publishes no partial result and allows recovery from the previous checkpoint

### Requirement: Checkpointed static capsule motion

An opted-in character SHALL be predictable from a committed checkpoint, fixed time step, movement intent and a matching immutable collision revision. Prediction SHALL use the authoritative planar acceleration, braking, gravity, collision filtering, skin, slope, step and ground rules. Placement and grounded status SHALL remain independent.

#### Scenario: Move from the placement checkpoint

- **WHEN** an upright capsule spawns beside cover, commits placement on a floor and predicts its next movement from that checkpoint
- **THEN** the placement step has no planar travel, the checkpoint can be both placed and grounded, and the next step moves once to the same wall clearance as the authoritative capsule

#### Scenario: Replay varied movement

- **WHEN** a seeded 10,000-step run includes diagonal wall slides, braking, acceleration changes, steps, slopes, falling and landing, with one through sixteen steps replayed from sampled checkpoints
- **THEN** replay reproduces the phase and ground decisions at every boundary, p99 position error relative to authoritative motion is at most one centimetre and repeated identical predictions have equal outputs without cumulative drift

#### Scenario: Reposition between unrelated predictions

- **WHEN** two starting points on opposite sides of cover are alternated repeatedly using the same prepared character
- **THEN** each result agrees with an isolated run from that point, including the first ground probe, blocking normal response and acceleration immediately following a dash

### Requirement: Static prediction eligibility and lifetime

Prediction SHALL use only eligible solid fixed geometry from an identified committed scene. It SHALL fail explicitly on missing placement, incompatible geometry, unsupported motion dependencies or invalid state. Predicting SHALL leave the simulation, committed queries, editing preview, event order and saved history intact. Disposal SHALL release all prediction resources.

#### Scenario: Reject changing support and a stale handle

- **WHEN** a profile requires a moving deck or pushable body, a query is requested before its first commit, or a retained predictor is used after teleport rebinding, scene replacement or restore
- **THEN** the caller receives a located eligibility, readiness or lifetime failure before publishing a predicted step and can reacquire against a compatible committed boundary

#### Scenario: Isolate capsules sharing a fixed scene

- **WHEN** two characters with different capsule dimensions use the same interaction groups and one teleports or leaves
- **THEN** the other retains its fixed collision revision and agrees with independent authoritative motion, including when the predicted and applied inputs differ
- **AND** restoring the world invalidates both the predictors and any unpublished sweep

#### Scenario: Keep remote actors outside the solve

- **WHEN** a visual actor, sensor and unrelated dynamic body cross the path while two Apps sharing one backend selection predict independently
- **THEN** the predicted trajectory matches the fixed-only reference, live bodies receive no impulses and hashes, queries, preview and ordered contacts match runs without prediction
- **AND** closing one App leaves the other's predictor usable

#### Scenario: Bound the replay workload

- **WHEN** a warmed target device replays twelve inputs repeatedly and cycles through acquisition, failed preparation, restore and disposal
- **THEN** the twelve-step prediction costs at most 1 ms at p95 and 2 ms at p99 on the declared qualification device, native live resources return to baseline and retained memory stabilizes after warm-up
