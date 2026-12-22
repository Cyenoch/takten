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

### Requirement: WebSocket inbound message high-water mark

The Bun RPC protocol SHALL apply a soft per-connection inbound message high-water mark. It SHALL pause a socket only after an actually queued message reaches `maxInboundBacklog` and only when both `pause` and `resume` exist, then resume after draining to a low-water mark. Already-read frames MAY temporarily exceed the mark and SHALL drain in order; non-queued `Ping` messages SHALL NOT pause the socket.

#### Scenario: Queued messages pause at the high-water mark and resume after draining

- **GIVEN** a Bun RPC connection with `maxInboundBacklog` 8
- **WHEN** the client sends a valid frame carrying 8 requests
- **THEN** the protocol calls `pause()` once after enqueueing the eighth message
- **AND** after the dispatcher drains to one quarter of the limit, the protocol calls `resume()` once and returns all 8 responses in wire order

#### Scenario: Pings do not count toward the queued high-water mark

- **GIVEN** an idle Bun RPC connection with `maxInboundBacklog` 8
- **WHEN** the client sends a frame of 8 `Ping` messages, a frame of 7 `Ping` messages plus 1 request, and then another request
- **THEN** the protocol returns 15 `Pong` messages and both responses in order without calling `pause()` or `resume()`
- **AND** closing the client completes server-side connection cleanup

#### Scenario: Already-read frames may temporarily exceed the soft high-water mark

- **GIVEN** a Bun RPC connection with `maxInboundBacklog` 8 and 6 requests already queued
- **WHEN** an already-read frame carrying 2 `Ping` messages and 6 requests is processed before the dispatcher drains
- **THEN** the protocol accepts all 6 requests without `1009`, pauses once at 8 queued messages, dispatches all 12 requests in wire order, and resumes afterward
- **AND** a later request still succeeds and closing the client completes cleanup

#### Scenario: Socket without a complete pause/resume pair keeps working

- **GIVEN** a Bun RPC socket object missing `pause`, missing `resume`, or missing both
- **WHEN** the client sends a valid batch reaching `maxInboundBacklog`
- **THEN** every queued message is dispatched in order without pausing or raising an error

### Requirement: WebSocket inbound frame message cap

The Bun RPC protocol SHALL reject a single WebSocket frame that decodes to more than `maxInboundBacklog` messages with close code `1009` before validation or dispatch.

#### Scenario: Oversized multi-message frame is rejected

- **GIVEN** a Bun RPC connection with `maxInboundBacklog` 8
- **WHEN** the client sends one JSON array frame or one SchemaBinary multi-message frame carrying 9 requests
- **THEN** the protocol closes the socket with code `1009`, dispatches none of those 9 requests, and accepts a new connection afterward

### Requirement: Runtime-portable server core without transitive Bun imports

`@takten/server` SHALL keep its portable HTTP helpers, token/ticket signing, RPC protocol, stream lease tracking, room state machine, and `ServerWsTransport` free of runtime imports from `bun`, `bun:*`, or `@effect/platform-bun`. Portable hashing and HMAC operations SHALL use standard Web Crypto (`crypto.subtle` / `crypto.getRandomValues`) while Bun-specific adapters stay confined to Bun entrypoints.

#### Scenario: Import portable server modules and `@takten/server/cloudflare` without Bun runtime APIs

- **GIVEN** a Worker bundle targeting `workerd` that imports `@takten/server/cloudflare`, Effect `HttpApi` helpers, ticket verification, RPC server handling, and `ServerWsTransport`
- **WHEN** the bundle is built with `bun`, `bun:*`, and `@effect/platform-bun` forbidden
- **THEN** bundling succeeds with zero Bun runtime imports in the output graph
- **AND** HMAC ticket verification, access-token verification, and RPC stream lease revocation produce identical results on Bun and `workerd`

### Requirement: Scoped Drizzle queries

The server SHALL offer opt-in Drizzle queries as Effects using the active Takten SQL client. Game code SHALL retain dialect-specific column, relation and projection types. Takten SHALL own connection lifetime and migration history. Drizzle SHALL stay outside simulation and shared client imports.

#### Scenario: Read a migrated table

- **WHEN** a server uses Drizzle to read related records inserted through SQL
- **THEN** selected fields and related rows have the declared types and decoded values, with no extra migration or connection setup

#### Scenario: Reject lossy Bun SQLite integer reads

- **WHEN** a Bun SQLite client returns integers as JavaScript numbers
- **THEN** Drizzle acquisition fails with a SQL error identifying the required bigint setting, while the original SQL client remains usable

#### Scenario: Roll back mixed queries

- **WHEN** a Bun SQLite or PostgreSQL transaction mixing Drizzle and SQL fails or is interrupted
- **THEN** both kinds of writes roll back together and later queries can use the client
- **AND** query failures preserve the typed driver failure without adding bound parameters to the error by default

### Requirement: Drizzle on D1

The Worker adapter SHALL use D1-safe SQLite queries, refuse interactive Drizzle transactions before invoking their callback and support atomic execution of bound statements through one D1 batch.

#### Scenario: Fail a batch on a Worker

- **WHEN** a Worker runs two writes and the second violates a unique constraint
- **THEN** the batch fails and the first write is absent
- **AND** the Worker runs without Bun or Node runtime imports or dynamic code generation

### Requirement: Committed database outcomes

The SQL adapter SHALL report the database transaction outcome to Effect and Drizzle. Multi-statement batches SHALL execute atomically on Bun SQLite and PostgreSQL. Engine queries SHALL preserve fixed column names and reject version overflow before writing.

#### Scenario: Aborted PostgreSQL transaction

- **WHEN** an application catches a statement error inside an aborted transaction
- **THEN** commit fails and after-commit actions stay dormant

#### Scenario: Failed batch

- **WHEN** a Bun SQLite or PostgreSQL batch violates a constraint
- **THEN** earlier writes roll back and a surrounding transaction retains ownership of its connection

#### Scenario: Configured names and numeric limits

- **WHEN** application name transforms are enabled
- **THEN** migrations and conditional writes retain their declared results and an unrepresentable next version leaves the row intact

### Requirement: Consistent snapshots and leases

The editor SHALL capture committed SQLite state. Only the current execution SHALL complete an idempotency record.

#### Scenario: Capture during a write

- **WHEN** an open SQLite transaction subsequently rolls back
- **THEN** no checkpoint can restore its tentative writes

#### Scenario: Key reuse

- **WHEN** an expired record is purged and recreated while the first execution is still running
- **THEN** the first execution loses its lease and the replacement owns its response

### Requirement: Atomic Worker storage

The server SHALL commit or remove a logical object and its associated business record atomically on D1. A deleted object SHALL retain its tombstone. A failed multipart abort SHALL remain recoverable from the database.

#### Scenario: Business constraint failure

- **WHEN** publishing an upload violates a game constraint
- **THEN** neither the new active object nor a committed upload is visible and the previous object stays intact

#### Scenario: Skipped business write

- **WHEN** a business table skips an insert or delete without reporting a SQL error
- **THEN** publication fails or deletion returns false, and the previously active object and its upload stay intact

#### Scenario: Recovery on another Worker

- **WHEN** a multipart abort fails and a new Worker runs cleanup
- **THEN** it can abort the recorded upload and mark the intent complete without access to the original Worker

#### Scenario: Scheduled object cleanup

- **WHEN** a Worker has more objects than fit in one cleanup page
- **THEN** successive scheduled invocations can resume scanning and reclaim old unindexed keys while retaining active and in-flight objects

#### Scenario: Late verification

- **WHEN** a verifier loses ownership or encounters a deletion
- **THEN** publication fails without changing the active pointer or reviving the object

### Requirement: Consistent migration policy

The build and server SHALL enforce the same SQL migration policy. Concurrent D1 starters SHALL converge only on a fully matching history.

#### Scenario: Concurrent startup

- **WHEN** two Workers apply the same pending versions
- **THEN** both can start and only one reports applying those versions

#### Scenario: Empty dialect branch

- **WHEN** either branch of a dialect pair contains only comments
- **THEN** compilation and startup reject the migration before any migration statement runs

#### Scenario: Transaction control

- **WHEN** a migration attempts to control its own transaction, including commands surrounded by Unicode whitespace
- **THEN** both compilation and runtime validation reject it
