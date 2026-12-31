# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
