# Spec Delta

## ADDED Requirements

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
