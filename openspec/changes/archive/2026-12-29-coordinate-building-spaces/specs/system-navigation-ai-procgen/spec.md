# Spec Delta

## ADDED Requirements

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
