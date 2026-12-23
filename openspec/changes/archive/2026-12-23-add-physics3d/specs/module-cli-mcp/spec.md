# Spec Delta

## ADDED Requirements

### Requirement: Inspect 3D physics through shared tools

The CLI and MCP SHALL expose the same bounded, read-only 3D physics inspection. Authored inspection SHALL report resolved shape definitions, owners and joint endpoints. Runtime inspection SHALL support ray, sweep, overlap, active pairs and state usage at a specified step. Responses SHALL identify source, revision and applicable step, hash and entity lifetime. Existing planar query results SHALL retain their meaning and format.

#### Scenario: Authored and simulated evidence

- **WHEN** a tool inspects two prefab occurrences and then queries a scene after one has fallen
- **THEN** the document result names each occurrence's resolved colliders and anchors, the simulation result identifies the actual step and changed pose, and a request for live contacts from a document explains the required source

#### Scenario: The same filtered query in both clients

- **WHEN** both clients issue a paginated query at the same recorded step with sensors excluded and a layer filter
- **THEN** ordered rows, collider and body identities, distances and pagination agree with the game service, and a cursor from another revision, step or filter is rejected

#### Scenario: Same tick after correction

- **WHEN** a client reads the first page of contacts and the run restores a different history at the same step and revision before the next page
- **THEN** both tools reject the old cursor and a fresh query returns only the new history
- **AND** a recording cursor remains valid only for the same immutable artifact, checkpoint, selected state and query

#### Scenario: No committed result

- **WHEN** a client asks for physical contacts in a game without the service, before its first physics step or beyond the allowed inspection budget
- **THEN** the result distinguishes the applicable reason from an empty successful query and the inspected session has not advanced

### Requirement: Physics diagnostics and measurements

Project checks, generated references, CLI and MCP SHALL agree on editable physics fields, valid shape and layer choices and diagnostic locations. Run inspection SHALL expose measured physics image size and capacity, body counts, active pairs and solver workload where available. Unavailable measurements SHALL be explicit.

#### Scenario: Inspect an invalid joint

- **WHEN** a prefab override redirects a hinge to the same body as its other endpoint
- **THEN** both clients and project checks identify the same revision, file, occurrence, joint relation and reason

#### Scenario: Diagnose a large checkpoint

- **WHEN** an agent inspects the same busy simulation at two recorded steps
- **THEN** each result attributes actual used physics bytes and counts to its own step, distinguishes reserved capacity from used bytes, and reports unavailable timing separately from a zero duration
