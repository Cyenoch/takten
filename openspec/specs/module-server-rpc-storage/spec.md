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

### Requirement: Opt-in administration routes

The server SHALL expose only the project's explicitly mounted admin groups under `/api/admin`. The host SHALL supply an operator identity resolver and a target-specific authorization policy. The server SHALL fail startup for an incomplete enabled group and isolate local demonstration credentials and data from real deployments.

#### Scenario: Start a game without administration

- **WHEN** the server starts without an admin mount and receives a request for an admin operation
- **THEN** no admin operation runs, the request returns a missing route and the game API, static host, RPC and room routes continue to work

#### Scenario: Select a read-only project contract

- **WHEN** the host composes profile lookup without the wallet and compensation groups
- **THEN** authorized profile requests succeed and a direct credit request cannot invoke a handler or receive the game's HTML fallback

#### Scenario: Fail an incomplete mount

- **WHEN** a mount lacks an identity resolver, lacks policy for a declared endpoint or enables credits on a store that cannot perform the required transaction
- **THEN** startup identifies the missing capability before serving the group and releases acquired resources

#### Scenario: Keep demo access local

- **WHEN** a developer runs the bundled example and then builds a production host
- **THEN** the example accepts only its local demonstration flow against isolated sample data and the production host refuses that identity and any demo credential

### Requirement: Authorization for every operator request

The server SHALL authenticate administrators separately from players, authorize the requested action and resource against the current deployment and realm, and reject stale operator contexts before returning protected data or applying a write. Browser writes SHALL require the configured trusted origin and a session-bound request. Authorization SHALL also cover replay, receipt, history and project-defined endpoints.

#### Scenario: Try a player identity and a read-only identity

- **WHEN** a player calls a protected endpoint or a read-only operator submits a credit directly
- **THEN** the player receives 401 and the read-only operator receives 403, with no account lookup beyond the authorized scope and no wallet change

#### Scenario: Switch identity or scope in another tab

- **WHEN** the browser now presents a different operator session, deployment or realm while a prior page submits its saved context
- **THEN** the service rejects the stale context before performing the operation, even if the new operator also has credit permission

#### Scenario: Attempt a cross-origin write or forge an actor

- **WHEN** a cookie-authenticated request omits the required origin or session binding, arrives from an untrusted origin or supplies an unauthorized target
- **THEN** the server rejects it and issues no receipt
- **AND** a client-supplied role or actor cannot override the verified principal

#### Scenario: Revoke permission after a successful credit

- **WHEN** the operator loses access and replays a previously successful request or requests its receipt
- **THEN** the service enforces current permission before exposing the prior result or any target data

### Requirement: Bounded operator reads

Admin reads SHALL use the game's authoritative data, return only permitted fields and set `Cache-Control: no-store`. Player IDs, ticket IDs and ledger integers SHALL retain exact string representations on the wire. History and audit reads SHALL have stable ordering, bounded pages and scope-bound cursors.

#### Scenario: Read a large balance and adjacent entries

- **WHEN** an operator looks up a string ID above the JavaScript safe integer range and pages through equal-time entries while a newer entry arrives
- **THEN** the returned identity and balances are exact and existing entries appear once across successive pages
- **AND** a cursor from another player or target yields no records for that other scope

#### Scenario: Keep private fields out of the response

- **WHEN** an operator reads a profile, permitted save metadata or credit history
- **THEN** the response omits login provider subjects, credentials, raw saves and unrestricted account or request data

### Requirement: Atomic ticketed credits

A credit SHALL use one durable identity per deployment, realm, operation and support ticket across operators. The server SHALL validate the target, currency, amount and reason, then commit one balanced ledger transfer and one immutable audit receipt together. An identical repeat SHALL return the original receipt. A different intent under that identity SHALL fail with a conflict.

#### Scenario: Two operators handle one ticket

- **WHEN** two authorized operators submit identical credits concurrently from separate connections
- **THEN** at most one transfer and one receipt commit, and a subsequent authorized lookup resolves to that receipt with the original operator
- **AND** an identical repeat after restart returns the same transaction ID and historical post-credit balance even if the wallet has changed again

#### Scenario: Change the ticket's meaning

- **WHEN** a request reuses a committed ticket with a different player, amount, currency or normalized reason
- **THEN** the service returns 409 and preserves the original ledger entries and receipt

#### Scenario: Roll back or lose the response

- **WHEN** the transaction fails after posting ledger entries but before persisting the receipt
- **THEN** neither change survives and a later authorized submission can complete once
- **WHEN** the response is lost after commit
- **THEN** an authorized ticket lookup returns the original result after a process restart

#### Scenario: Reject invalid economic operations

- **WHEN** the target is unknown, the amount is malformed or outside policy, the currency is unavailable or the funding account cannot cover the credit
- **THEN** the server returns a declared failure without changing the wallet or reserving a successful ticket

#### Scenario: Observe the result through the game

- **WHEN** an online player refreshes authoritative wallet data or an offline player reconnects after the credit
- **THEN** the ordinary game wallet read reflects the credit once and a stale session or save cannot undo it

### Requirement: Auditable ticket recovery

The service SHALL provide scoped receipt lookup by ticket and a permission-gated player audit history. A receipt SHALL identify its target, ticket, initiating operator, timestamp, reason, currency, amount, ledger transaction and resulting balance. Rejections and execution failures SHALL emit separate redacted operational events.

#### Scenario: Distinguish absence from failure

- **WHEN** an authorized operator looks up a ticket that has no visible committed receipt
- **THEN** the service reports absence without claiming the outstanding request failed
- **AND** unavailable storage yields an explicit failure distinguishable from absence

#### Scenario: Preserve an attributable record

- **WHEN** one operator credits a player, a second repeats the request and a third is denied access to the audit view
- **THEN** the authorized history shows one original receipt, the denied attempt is attributable in protected logs and public diagnostics contain no credentials, raw request bodies or reason text

### Requirement: Framework-independent Web SDK

The Web SDK SHALL derive typed Promise calls from the project's portable HTTP contract. It SHALL support cancellation, preserve declared error tags and distinguish transport, timeout, cancellation, HTTP and decoding failures. It SHALL require no game initialization or framework provider and SHALL never retry a write automatically.

#### Scenario: Call an endpoint from an independent browser

- **WHEN** a browser application imports the project package, opens a session and calls a project-defined operation
- **THEN** request parameters and success fields are inferred and a declared business failure can be narrowed using the public error discriminator without inspecting an Effect runtime failure

#### Scenario: Cancel a slow request and handle malformed replies

- **WHEN** the caller aborts a pending read, another read times out and another receives a malformed success body
- **THEN** the caller can distinguish all three outcomes, the cancelled transport is interrupted and later calls remain usable
- **AND** an undecodable write reply never triggers a second submission

#### Scenario: Avoid disclosing low-level HTTP details

- **WHEN** a proxy returns an unexpected error page or a connection fails before a usable response
- **THEN** the SDK distinguishes HTTP status from network failure without passing raw proxy bodies, headers or credentials to the UI

### Requirement: Target-scoped roles with fixed permissions

The optional role service SHALL provide fixed permissions and immutable administrator, support and viewer roles. Only the administrator SHALL be able to list, create and edit custom roles for the current target. The host SHALL supply the authenticated identity and role binding. The service SHALL resolve the current grants on every request.

#### Scenario: Save an allowed permission set

- **WHEN** an administrator creates a role and updates its name and permissions
- **THEN** the same role ID and the last committed grants survive restart in that target
- **AND** a concurrent edit based on an older version fails without overwriting the newer grants

#### Scenario: Protect the fixed catalog

- **WHEN** an operator attempts to edit a built-in role, grant an unknown or reserved permission, omit a prerequisite or write without management access
- **THEN** the service rejects the request and preserves the role definitions

#### Scenario: Revoke a permission during a session

- **WHEN** an operator holds a reviewed credit and the administrator removes credit issuance from the operator's role
- **THEN** the previous context can no longer submit the credit, a fresh session reflects the changed permissions and the ledger retains its previous balance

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
