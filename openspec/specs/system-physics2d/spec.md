# Physics2D

## Purpose

`@takten/physics2d` owns bodies, colliders, joints, sensors, materials, events and queries. Box2D 3.2 is the default backend and Rapier is selectable. The legacy built-in backend is maintenance-only. Authoring tools and games use feature contracts rather than backend-specific objects.

## Requirements

### Requirement: Body and collider integration

The system SHALL support static, dynamic and kinematic bodies, shape and layer filtering, sensors, surface velocities, joints and area effects and define synchronization of ECS transforms and backend state, including path- and animation-driven moving platforms. The system SHALL report invalid shapes and unsupported capabilities with component context.

#### Scenario: Body and collider integration

- **WHEN** a test will carry a character and a dynamic body on a moving platform driven by path or animation
- **THEN** Sweep into a wall and floor and verify ordered normals and actual movement. Fire a fast body at thin geometry and verify continuous collision where enabled.

### Requirement: Queries and ordered contacts

The system SHALL provide stable ray, overlap, sweep and active-contact queries with documented ordering and step visibility and deliver begin and end contacts in deterministic order. The system SHALL expose collision information suitable for gameplay, including normals, actual movement and impact data where supported.

#### Scenario: Queries and ordered contacts case 1

- **WHEN** a test will run the shared contract fixtures for each backend and compare queries, ordered contacts and constraint behavior within declared tolerances
- **THEN** For rollback-capable configurations, restore while contacts and joints are active and compare suffix hashes.

#### Scenario: Queries and ordered contacts case 2

- **WHEN** a test will carry a character and a dynamic body on a moving platform driven by path or animation
- **THEN** Sweep into a wall and floor and verify ordered normals and actual movement. Fire a fast body at thin geometry and verify continuous collision where enabled.

### Requirement: Character locomotion

The system SHALL provide character movement for floor, slope, wall, ceiling, stair and moving-platform cases and keep requested movement, external velocity and collision response distinct. The system SHALL express jump buffering, coyote time, variable jump height and corner correction in step-based settings.

#### Scenario: Character locomotion

- **WHEN** a test will verify a buffered jump fires on landing, coyote jump works on the final configured step, releasing jump reduces its height, and offset corners behave within configured bounds
- **THEN** Restore mid-jump and compare replay hashes.

### Requirement: Backend conformance and rollback

The system SHALL use backend conformance fixtures, with rollback and portability qualified per backend and target and rehydrate broadphase, solver and contact state before stepping if required by the backend. The system SHALL expose optional collider, contact, joint and sleep-state overlays without altering gameplay.

#### Scenario: Backend conformance and rollback

- **WHEN** a test will run the shared contract fixtures for each backend and compare queries, ordered contacts and constraint behavior within declared tolerances
- **THEN** For rollback-capable configurations, restore while contacts and joints are active and compare suffix hashes.
