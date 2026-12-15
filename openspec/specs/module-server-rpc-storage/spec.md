# Server, RPC & Storage

## Purpose

Takten supports authoritative rooms, typed game HTTP APIs, scoped development services and account-bound persistence. Simulation runs headlessly in the server process.

`@takten/server` owns authoritative hosting, `@takten/net` owns networking, `@takten/api-client` owns client API calls, and tools host and save server own development services and cloud saves respectively.

- Room creation, authenticated seat assignment, reconnect, deterministic stepping and graceful drain.
- Bundled game API and room host, with separate deployment when room ownership and routing can be coordinated.
- Typed HTTP operations on web and both mini-game hosts, and declarative Docker-backed local services.
- Authenticated save access and compare-and-swap revisions.

## Requirements

### Requirement: Authoritative room and seat lifecycle

The system SHALL authenticate before granting a room seat. The server owns identity and the seat-to-connection mapping. Reconnects recover only the authorized session. The system SHALL make room lifecycle transitions explicit and step each room exactly once per scheduled step and use bounded queues and account for real transport backpressure.

#### Scenario: Authoritative room and seat lifecycle

- **WHEN** a test will run two rooms concurrently and verify seat isolation and independent tick counts
- **THEN** Attempt a mismatched identity and reconnect twice. Verify one authoritative seat and bounded transport queues. Drain the host and observe declared connection outcomes with no surviving room resources.

### Requirement: Room isolation and drain

The system SHALL scope room work, transports and persistence and distinguish per-room state isolation from process isolation. On shutdown, refuse new rooms, drain or close existing connections by deadline, and release all owned resources. Split deployments need unique room ownership, idempotent provisioning, scoped expiring tickets and routing that excludes draining owners.

#### Scenario: Authoritative room and seat lifecycle

- **WHEN** a test will run two rooms concurrently and verify seat isolation and independent tick counts
- **THEN** Attempt a mismatched identity and reconnect twice. Verify one authoritative seat and bounded transport queues. Drain the host and observe declared connection outcomes with no surviving room resources.

### Requirement: Networking and recovery

The system SHALL keep lockstep, rollback prediction and authoritative replication behind the networking contract and bound prediction by the retained rollback and presentation-event windows. The system SHALL expose stalled seats, confirmed steps, rollback counts and transport statistics and apply replication interest filters without letting client visibility determine authoritative state.

#### Scenario: Networking and recovery

- **WHEN** a test will run two peers with real action input, physics and audio under delay and packet loss
- **THEN** Report the stalled seat, reconnect to the same authorized seat and compare confirmed hashes after recovery. Presentation emits each confirmed impact once per peer.

### Requirement: Portable HTTP contracts

The system SHALL define endpoints with Effect HTTP APIs and keep shared schemas and domain types portable. The game client delegates transport to `Platform.httpSend`. Specify JSON requests and responses, byte limits, headers, empty replies, cancellation and typed transport, status and decoding errors consistently. The system SHALL reject unsupported streaming and payload shapes explicitly.

#### Scenario: Portable HTTP contracts

- **WHEN** a test will run the same API contract tests over web and the two mini-game adapters
- **THEN** Check header exposure, empty replies, invalid payloads, interruption and size errors. Build a device target with an indirect server-only import and verify rejection.

### Requirement: Account-bound storage

The system SHALL keep storage authenticated at the request boundary. The authenticated identity selects the account and authorized slot. The system SHALL validate payload size and revisions and compare and update atomically and keep credentials out of child process output, app bundles and logs.

#### Scenario: Account-bound storage

- **WHEN** a test will submit two writes using the same expected revision
- **THEN** Exactly one succeeds. One account cannot read another account's slot. The losing writer receives the current revision without overwriting it.

### Requirement: Scoped development services

The system SHALL give external service execution its own approval tied to the canonical project and effective configuration and serialize operations for the same project. The system SHALL use stable resource identities, verify labels before managing Docker resources, bind ports locally and publish credentials atomically with restrictive access. Pass minimal process environments. Probe real mapped ports using real credentials before reporting readiness.

#### Scenario: Scoped development services

- **WHEN** a test will start local services for two projects with conflicting preferred ports
- **THEN** Verify independent identities and usable published credentials. Missing or stopped Docker, denied approval and failed probes produce distinct diagnostics and release partially acquired resources.
