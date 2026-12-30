# Spec Delta

## ADDED Requirements

### Requirement: One scoped bundled room process

`runRoomServer` SHALL host the game HTTP API, directory and authenticated room upgrades on one listener with one authoritative room manager. It SHALL publish readiness only after configuration, migrations, required storage and selected game resources are usable. Failed or interrupted startup SHALL identify the stage and release acquired resources.

#### Scenario: Enter the room chosen by the API

- **WHEN** the prepared game starts cold, authenticates two players and matches them through its directory
- **THEN** both upgrades reach the room selected by the API, the room prepares and binds one App, and HTTP and WebSocket observations agree on room identity and capacity

#### Scenario: Respect configured routing and body limits

- **WHEN** a project mounts its game API under a custom prefix, supplies a different room upgrade prefix and configures a body limit
- **THEN** the API and ticketed upgrade reach the intended handlers through those paths, and an oversized request fails before game logic runs

#### Scenario: Fail before publishing readiness

- **WHEN** startup encounters a failed migration, missing solver, incompatible navigation data, failed binding, occupied port or cancellation
- **THEN** no readiness notification escapes that failed startup, the error names the failing stage, and a corrected start can reuse the port and released capacity
- **AND** a failed migration reports `migration` before the directory or listener starts, and a corrected launch runs the startup hook once for the whole process

### Requirement: Separate liveness, readiness and match capacity

The bundled process SHALL expose minimal liveness and readiness responses independently of match capacity. Readiness SHALL reject new traffic during maintenance or a required dependency failure. Private maintenance SHALL stop new admission while preserving the routes needed to finish and recover existing matches.

#### Scenario: Fill the last available room

- **WHEN** a healthy server reaches capacity and later loses a required storage dependency
- **THEN** discovery first reports full with liveness and readiness at 200, then readiness returns 503 while liveness still reports a running process
- **AND** restoring the same pool returns readiness to 200 unless the process has entered drain

#### Scenario: Maintain a running room

- **WHEN** private maintenance begins during play with one reconnecting participant and one unused newcomer ticket
- **THEN** readiness becomes 503 before another allocation, the active connection and eligible resume still reach the room, and the newcomer cannot join
- **AND** public endpoints expose no maintenance control, credentials or internal dependency details

### Requirement: Awaitable bundled room shutdown

Maintenance, interruption, SIGTERM, SIGINT and explicit drain SHALL converge on a single bounded shutdown. The process SHALL cancel unfinished creations, settle waiting rooms, let running rooms finish within the deadline and freeze settlement at one committed boundary. Every waiter SHALL observe the actual outcome after cleanup.

#### Scenario: Race a match end with two stop signals

- **WHEN** a room ends while the process receives SIGTERM and SIGINT, another room is waiting and a third is still loading
- **THEN** exactly one result per match and player commits for the completed match, the other rooms close, the listener and resources are released once and the clean process exits successfully

#### Scenario: Distinguish deadline and persistence outcomes

- **WHEN** a room outlives the drain deadline, settlement fails or persistence exceeds the settlement timeout
- **THEN** the affected room reports interruption, `settle_failed` or `settle_timeout` as applicable, a failed settlement reaches the process as failure and the port is released
- **AND** cancelling one waiter cannot abandon cleanup or cause a second settlement
