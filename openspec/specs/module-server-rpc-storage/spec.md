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

### Requirement: One predicted world declaration for both roles

A shared `definePredictedWorld` declaration SHALL produce an immutable replication plugin, a compatibility fingerprint and typed host and client bindings. One ordered description SHALL determine command and private state layouts, projected component slots, event indices, rates, field names and encoded sizes for both roles.

#### Scenario: Compile once for a host and two clients

- **WHEN** a host and two clients use the same declaration with a 12-byte command, a 112-byte private state and two reliable events
- **THEN** all three agree on widths, field offsets, event order, rates and fingerprint, and each client can submit only commands of the declared type
- **AND** changing the command layout updates both codecs and the reported sizes from that declaration alone

#### Scenario: Exchange a changed enum with equal width

- **WHEN** one role changes the order of two equipment values or changes a quantization scale while retaining the field width
- **THEN** the fingerprints differ and the incompatible peer receives a version refusal before taking control

### Requirement: Checked fixed layouts and selected public fields

Predicted layouts SHALL encode only declared fields in fixed order, enforce representable ranges and exact lengths, and identify malformed data by field and byte offset. Public projections SHALL exclude local entity handles and private fields. The host SHALL use one priority decision for player visibility and send order. Within a priority, each recipient's continuously due actors SHALL make progress whenever their whole records can repeatedly fit after higher priorities.

#### Scenario: Rotate equally prioritized changes

- **WHEN** a visible group moves on every snapshot and only part of the group fits
- **THEN** accepted deltas rotate through all eligible actors for that recipient, including when packets share a timestamp
- **AND** a declined write preserves the waiting order, and an actor that cannot fit keeps its turn while smaller changes can use the remaining space

#### Scenario: Transfer a projected sparse component at capacity

- **WHEN** a component moves between actors and only one of their changes fits in this recipient's delta
- **THEN** the host SHALL include the release with or before the dependent addition, taking the recipient's visibility and accepted packets into account
- **AND** if only the release fits alongside higher-priority traffic, the holder's other changes SHALL retain their turn
- **AND** a declined write, a late acknowledgment or packet loss SHALL NOT free a row early

#### Scenario: Exchange several full sparse stores

- **WHEN** the old holders each need a row released by another actor
- **THEN** the host SHALL deliver a fitting exchange together or make progress through complete component removal records followed by the latest eligible changes
- **AND** peers declaring different sparse capacities SHALL fail the compatibility check before play

#### Scenario: Exchange rows on every snapshot

- **WHEN** equally prioritized actors keep moving and exchanging full sparse rows, and one complete change fits with the releases it needs
- **THEN** the oldest eligible actor SHALL receive its full turn with those releases, even if their holders come later in the projected order
- **AND** each holder appears at most once in that order and a release alone preserves its turn for pending changes

#### Scenario: Split changing dependencies across packets

- **WHEN** an actor's complete change fits only in a separate packet and its required sparse rows keep moving between eligible holders
- **THEN** the host SHALL deliver releases that let the waiting actor make progress across packets
- **AND** the host SHALL respect each holder's current visibility, priority and backpressure allowance
- **AND** a change in the priority of the next release SHALL NOT let peers of the same priority continually reclaim previously reserved rows and starve the waiting actor

#### Scenario: Use a free row after a change in release priority

- **WHEN** an actor waits for a far holder to release a row, then requests a different row held by another far actor
- **THEN** a near actor SHALL be able to use the first freed row even if the waiting actor has a higher priority
- **AND** a release excluded by connection pressure SHALL NOT reserve capacity in another store

#### Scenario: Change the requested stores during a split transfer

- **WHEN** a transfer needs releases from multiple priorities
- **THEN** every required release SHALL have an eligible source before the host reserves a release for this transfer
- **AND** a near release SHALL NOT promote a far release for another store
- **AND** while a transfer waits on the same outstanding row, other actors SHALL make progress using rows the transfer has abandoned, including after a removal sent under pressure

#### Scenario: Use independent capacity during a split transfer

- **WHEN** a transfer needs a separate release packet and another eligible change fits in that packet using an unrelated sparse store or a spare row of the same store
- **THEN** the split SHALL allow that change to progress in priority order, including when the actor first enters view
- **AND** a declined packet SHALL preserve both the prior occupancy and the waiting actors' turns

#### Scenario: Preserve accepted releases through a simulated ordered connection

- **WHEN** a simulator advertises ordered delivery over a transport that can lose or reorder datagrams
- **THEN** an accepted release SHALL reach the recipient before any subsequent addition on that connection, even under simulated loss

#### Scenario: Quantize a public position

- **WHEN** a component containing a private inventory and a local reference projects only a position of minus 1.125 metres at centimetre precision
- **THEN** a visible peer receives minus 113 centimetres and neither private value, while a hidden peer receives no position

#### Scenario: Reject invalid encodings without partial writes

- **WHEN** a developer selects a local entity handle, writes an out-of-range value after valid fields or decodes a truncated view with a nonzero buffer offset
- **THEN** registration names the illegal reference, the failed write preserves the destination, and the decode reports the first missing field and offset relative to that view

### Requirement: Declared remote motion samples

A predicted world MAY bind remote motion to selected public fields and bit masks. Sampling SHALL use the declared position, velocity, yaw, phase and ground contact for the displayed actor. An absent binding or missing required component SHALL yield no sample. Binding changes SHALL participate in compatibility checks.

#### Scenario: Sample equivalent motion in two layouts

- **WHEN** two profiles place the same motion values in differently named and ordered public fields and select different flag bits
- **THEN** each profile returns the same decoded motion from its own data and changing only a field binding or mask changes its fingerprint
- **AND** identical speed with different contact bits produces distinct grounded values

#### Scenario: Omit or invalidate a motion field

- **WHEN** a profile omits the binding or an actor loses a required component
- **THEN** sampling returns no motion until a complete bound sample is available
- **AND** a declaration selecting a private field or overlapping masks fails before binding with the offending field path

### Requirement: Predicted session binding lifetime

Each App SHALL own one matching live binding and its mutable history. A binding SHALL be complete before any session data is dispatched. Only a bound client SHALL construct the prediction model. Closing the session or releasing the binding SHALL end its callbacks and pending work exactly once.

#### Scenario: Receive a departure and return during one display frame

- **WHEN** a client accepts two successive checkpoints that remove and then reintroduce a public actor before the next render
- **THEN** checkpoint subscribers SHALL observe both in order with the corresponding installed entities, even when reconciliation uses only the final checkpoint
- **AND** only a fully installed baseline SHALL notify subscribers, before dispatch of its buffered outcomes
- **AND** cancelled subscriptions SHALL receive no later notifications

#### Scenario: Bind two rooms and an already connected client

- **WHEN** two rooms share a declaration, a client connects synchronously on subscription and the first room closes during play
- **THEN** the client handles its first packet with the correct binding, the model is created once for that client and the second room continues with its own sequence and event history

#### Scenario: Reject conflicting registration

- **WHEN** a caller binds the wrong declaration, binds twice, supplies a second visibility filter or tries to assign a predicted entity to a client
- **THEN** the caller receives a configuration error identifying the conflict and the established binding retains control

### Requirement: Deadline-based replication room pacing

Managed replication rooms SHALL schedule an integer number of fixed steps against elapsed monotonic time at the declared rate. A turn SHALL process at most three overdue steps and retain outstanding debt while eligible. Catch-up SHALL preserve each committed tick, ordered result and history sample and may coalesce replaceable state to the latest boundary.

#### Scenario: Measure one minute of sustained work

- **WHEN** a warmed room runs at 60 Hz with 30 Hz state delivery for 60 seconds under idle and admitted full load
- **THEN** each run completes 3,600 steps within one step of tolerance, with p99 scheduling error at most one interval and consecutive tick numbers
- **AND** steady state intervals are at most 50 ms at p95 and 100 ms at p99 on an uncongested link

#### Scenario: Catch up across a snapshot deadline

- **WHEN** seven steps are due, each emits a result and the room remains eligible
- **THEN** the host yields after at most three steps per turn, commits all seven in order with the same fixed duration and exposes every result and history sample
- **AND** only the newest eligible state is published per turn and the next regular deadline retains its original phase

### Requirement: Waiting room network progress

Replication network deadlines SHALL progress independently of gameplay. Waiting and suspended rooms SHALL process handshakes, control traffic and timeouts without accruing gameplay time. Once started, an eligible draining room SHALL keep its existing schedule until settlement or the drain limit.

#### Scenario: Idle before the match

- **WHEN** a valid peer answers idle probes for ten seconds in a waiting room while a second peer omits Hello
- **THEN** the first stays connected, the second expires at its five-second handshake deadline and gameplay remains at tick zero
- **AND** starting the room produces its first step after one running interval, with no waiting-time burst

#### Scenario: Drain between two scheduled turns

- **WHEN** a running room with an active seat enters drain immediately before its next deadline
- **THEN** that deadline still applies, settlement stops further steps and closing releases all pending wakes and peer callbacks

### Requirement: Observable room overload

The host SHALL report deadline error, committed rate and outstanding step debt per room. Six or more overdue steps SHALL block new room allocation. Continuous overload for one second SHALL start controlled drain. A failing room SHALL settle once and relinquish its work without advancing another room's timeline.

#### Scenario: Recover from a temporary stall

- **WHEN** one room falls six steps behind, another remains ready to run and the first catches up within one second
- **THEN** new allocation pauses during overload, the second gets a turn between catch-up batches, and capacity reopens once all rooms recover and no drain is active

#### Scenario: Sustain overload or fault one room

- **WHEN** debt stays at or above six steps for one second or a room throws during a scheduled step
- **THEN** sustained debt triggers drain with a reported cause, while a simulation failure closes the affected room with a simulation error and healthy rooms retain independent clocks

### Requirement: Prepared room publication

A managed replication room SHALL accept one scoped game preparation or one synchronous builder. Creation SHALL reserve capacity and publish one waiting room only after its App, simulation inputs, host and bindings are ready. Players SHALL encounter the prepared scene on the first scheduled step.

#### Scenario: Wait for the last binding

- **WHEN** a game has entered its layout and its host binding is still waiting for a dependency
- **THEN** the reservation counts against capacity, the room is absent from active listings, tickets and upgrades are refused and the simulation has completed zero steps
- **AND** after binding succeeds the published room uses the same App, host, seed and configured rate, and starting it advances that App once per scheduled step

#### Scenario: Select one preparation path

- **WHEN** configuration supplies both preparation paths, omits both or selects scoped scene preparation for a rollback room
- **THEN** configuration fails before creating a room and identifies the conflicting or missing option
- **AND** a builder-only game still starts through its selected host mode

### Requirement: Isolated room startup and teardown

Each prepared room SHALL own its platform, mutable game and solver state, subscriptions, loop and transport through shutdown. Failed preparation SHALL identify the room, stage and failed input safely. Cancellation and drain SHALL retire partial work, release capacity and prevent late completion from publishing a room.

#### Scenario: Share compiled inputs across two rooms

- **WHEN** two rooms use the same compiled layout with distinct seeds and independently advance, then one closes
- **THEN** each room follows its isolated input trace, the survivor continues with independent time and queries, and the closed room receives no further steps or network callbacks

#### Scenario: Fail before publication and retry

- **WHEN** platform acquisition, game build, scene load or host binding fails separately after a reservation
- **THEN** creation reports the matching stage, no ticket or live room escapes, acquired resources close once and a fresh creation can reuse the name and capacity with a fresh identity

#### Scenario: Drain while preparation is suspended

- **WHEN** the caller cancels or the host begins draining during an outstanding load or binding
- **THEN** shutdown waits for cleanup, a late completion cannot replace an active room, and live room, transport and native resource counts return to their prior levels

### Requirement: Private match result pages

The regional room directory SHALL support an optional game-defined page selector for authenticated match results. The server SHALL derive the reader from the session and authorize the requested page for that player and match. Games MAY publish completed pages during play and persist them through settlement. Ordinary reads SHALL retain their existing settlement semantics.

#### Scenario: Read a completed page while the match continues

- **WHEN** a player requests a published page during play and repeats that request after reconnecting
- **THEN** both responses describe the same authorized record, independent of the currently observed player

#### Scenario: Separate private results by owner

- **WHEN** a different player requests the same selector and match or a client requests an unpublished or unsupported page
- **THEN** the server returns only that caller's authorized page or a typed failure and withholds other players' data

#### Scenario: Recover a page after settlement

- **WHEN** an authenticated participant reads a persisted page after the room closes
- **THEN** the game can return the same page under the original match and player binding
- **AND** reads without a selector still report the ordinary pending or complete match result
