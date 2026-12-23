# Spec Delta

## ADDED Requirements

### Requirement: Composable spatial simulation

A simulation using 3D physics SHALL have one spatial transform history and propagation pass per fixed step, independent of graphics registration order. Presentation entities SHALL stay outside the solver. Presentation-only graphics SHALL allow simulation physics while keeping visual components outside the simulation layout.

#### Scenario: Shared transform ownership

- **WHEN** a game registers physics before or after its spatial graphics plugin, or registers only physics on a headless host
- **THEN** the simulation has one spatial pose history, a moving body advances once, and adding visual-only entities with matching numeric ids has no effect on physics

#### Scenario: A presentation model follows a simulation body

- **WHEN** a game displays an interpolated body through a separate presentation root, pauses, teleports it, restores and replaces its simulation scene
- **THEN** the visual follows the sampled pose once per frame, snaps at discontinuities and releases its association when the source lifetime ends
- **AND** parent relations stay within one World, an unrelated same-numbered visual keeps its own pose and full simulation hashes agree with the same simulation run headlessly

#### Scenario: Merged editor preview

- **WHEN** the editor previews a body and a locally parented model with the presentation definitions merged into its preview World
- **THEN** one local hierarchy propagates the body pose and the preview acquires no duplicate physics history

#### Scenario: Optional storage

- **WHEN** a game with only planar simulation or presentation-only graphics runs without 3D physics
- **THEN** its previous recording, World layout, entity allocation, saved snapshots and state hashes are preserved

### Requirement: Physics pose authority

Physics SHALL resolve this step's local poses and same-World parent relations after gameplay updates. Dynamic bodies SHALL own their simulated position and orientation from the first solve until removed or explicitly teleported. Kinematic targets SHALL drive ordinary movement. The final transform pass SHALL propagate solved poses to descendants, including interpolation discontinuities.

#### Scenario: Parent moves in the current update

- **WHEN** gameplay moves a rigid ancestor of a fixed collider during update and the collider's previous global pose differs
- **THEN** physics uses the new pose during that step and the final visible branch agrees with the committed collider

#### Scenario: Teleport and ordinary movement

- **WHEN** a dynamic body with a model child is explicitly teleported, then moves normally for a step
- **THEN** the body and child snap together on teleport, the requested velocity policy takes effect, and subsequent display samples interpolate from the new branch

#### Scenario: Competing writes

- **WHEN** a timeline or a direct transform write tries to drive an active dynamic body outside the teleport operation
- **THEN** the conflict identifies the body and affected pose field before another solve and directs the caller to a kinematic target or teleport

### Requirement: Physics restore identity

The simulation layout SHALL distinguish incompatible physics image formats, solver builds, capacities and collision geometry. World restore and rollback history SHALL let the owning runtime prepare an opaque resource from validated candidate bytes before replacing any live state. An accepted restore SHALL publish the new solver generation before any observer can query or step, including a restore to the same tick.

#### Scenario: Compatible checkpoint, different history

- **WHEN** an App restores a checkpoint with a different set of contacting colliders at the same tick via either restoration entry point
- **THEN** even a query in the first observer sees the restored identities and contact set without advancing simulation or rerunning component creation hooks

#### Scenario: Same-layout damaged image

- **WHEN** a direct snapshot or writable ring slot has valid layout, row counts and outer length but its solver payload fails validation or native decoding
- **THEN** restore rejects it before publishing, releases temporary owners, preserves the previous Arena, pending work, restore count, ring position and query results, and calls no restore observers
- **AND** the next valid step agrees with the original uninterrupted game

#### Scenario: Failure after replacement

- **WHEN** a restore observer fails after the new Arena and solver have been published
- **THEN** the advanced restore count identifies the replaced history, the session faults and cannot continue from stale physical results
- **AND** the caller can resume after a successful known-good recovery and must terminate the session if recovery also fails

#### Scenario: Incompatible checkpoint

- **WHEN** a game attempts to load a World captured with a different solver image version, geometry definition or image limit
- **THEN** the conflicting layout is rejected before replacing the live World and the existing game can continue from its original state
