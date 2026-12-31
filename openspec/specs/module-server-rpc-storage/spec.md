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

### Requirement: Negotiated authoritative input replication

Only peers that complete the matching predicted handshake SHALL exchange bounded binary input, snapshot and control frames on one ordered connection. Authority over entities SHALL stay with the host. Each message SHALL be validated in full against the current role, room, generation, phase and declared layout before it changes observable state.

#### Scenario: Exchange both reference frames

- **WHEN** a player sends the 55-byte command fixture and the host replies with the 189-byte delta fixture
- **THEN** the host reads sequence one for generation seven at view tick 8.5, and the client reads tick 12, input ACK one, self ID 11 and a public position of minus 1.13 metres on X for ID 12
- **AND** the opposite encoders reproduce the exact bytes including the 28-byte timing and delivery prefix

#### Scenario: Reject damage in the last record

- **WHEN** a message with a valid acknowledgment and an early removal ends with a truncated record, unknown bit, invalid enum, non-finite value or trailing byte
- **THEN** the peer receives a protocol failure and no acknowledgment, entity, private state, timing sample, outcome or input from that message takes effect

#### Scenario: Enforce sender rights

- **WHEN** a player submits entity state or an outcome, a spectator submits input or a replaced connection sends a previously valid control
- **THEN** none can affect the controlling seat or the authoritative World
- **AND** separate ordinary sessions can still transfer ownership, settle claims and serve filtered spectator views

### Requirement: Sequenced player input and control messages

The host SHALL schedule the first sequence of each control generation after readiness and installation of its baseline. Each input batch SHALL carry one to six consecutive commands with their original display samples. A seat SHALL retain at most 64 commands and admit at most eight positions from its next expected sequence. Transport receipts SHALL be independent of step consumption.

#### Scenario: Establish the consumption boundary

- **WHEN** a loaded player sends ready, receives the placement baseline, acknowledges its tick and receives start
- **THEN** each control occupies 37 bytes, sequence one maps to the announced tick and input before that tick cannot advance the simulation acknowledgment
- **AND** a forged start, premature acknowledgment or previous-generation ready cannot arm the player

#### Scenario: Overlap input from consecutive frames

- **WHEN** the reference client sends three records, repeats the last two with two new ones and then sends six records
- **THEN** the messages occupy 89, 106 and 140 bytes, repeated bytes retain their original aim, each sequence runs at most once and a new action edge leaves in its sampling frame

#### Scenario: Distinguish an invalid repeat from a late input

- **WHEN** a retained command repeats with changed bytes, an input arrives for a substituted slot or a command exceeds the future window
- **THEN** the conflicting sender is isolated, the late input receives the previous disposition and the out-of-window command requests recovery without growing the queue

### Requirement: Recipient-specific committed snapshots

A player SHALL receive its complete private checkpoint and a bounded set of visible absolute changes by network identity. Public records SHALL express presence, removal, entry and jump independently of earlier byte differences. Delivery SHALL track accepted packets and component versions per recipient. Ordinary snapshots SHALL target 1,232 bytes and never exceed 2,048 bytes.

#### Scenario: See damage without another input

- **WHEN** the next committed tick changes health while the input acknowledgment stays equal
- **THEN** the newer 112-byte private block replaces the player's earlier values, the player's own motion appears once, and other recipients receive only authorized public fields

#### Scenario: Leave, return and move discontinuously

- **WHEN** a known actor leaves visibility, re-enters before the removal is acknowledged and then jumps to the same numeric position
- **THEN** the peer receives a five-byte removal, a complete entry under the same living ID and a forced pose with reset history
- **AND** a late acknowledgment from before re-entry cannot suppress current fields or restore a destroyed entity

#### Scenario: Defer a record at capacity

- **WHEN** including another record would exceed the hard limit or the transport declines the packet
- **THEN** no partial record is sent, the omitted version remains due and an unaccepted packet supplies no delivery credit

### Requirement: Complete predicted baseline installation

An initial, reset or recovery view SHALL contain one tick, control generation, private checkpoint, event watermark and complete visible set. The receiver SHALL install it once after validating all parts. Limit each part to 4 KiB and the series to eight parts, 32 KiB and one second. A failed series SHALL preserve the last complete view and keep input disarmed.

#### Scenario: Install a multi-part view while play continues

- **WHEN** an actor changes after the first part is frozen, a later outcome arrives and the final part validates
- **THEN** all prior absences and new identities become visible together, old input and sample history are cleared, later outcomes are released in order and the next delta contains the newer change
- **AND** only the installed tick receives baselineApplied, including when one part carries both boundary flags

#### Scenario: Reject an incomplete replacement

- **WHEN** the series repeats an ID, mixes ticks, has an unmatched tail, requires a ninth part, exceeds either byte budget or times out
- **THEN** the receiver cannot publish a partial view or acknowledge installation and the failure identifies the conflicting boundary or capacity

### Requirement: Ordered recipient outcomes and bounded recovery

The host SHALL assign contiguous reliable event numbers after filtering each recipient's outcomes and send them before related state. Each actionable input SHALL reach a terminal disposition. A normal snapshot watermark SHALL preserve pending delivery. Only a complete baseline SHALL absorb historical presentation through its watermark.

#### Scenario: Filter a shot and settle its action once

- **WHEN** an accepted shot produces several impacts, one observer can hear only a cue and a delayed action is rejected
- **THEN** each recipient's sequence has no hidden gaps, the cue discloses no shooter identity or exact position, and the player receives one disposition per action under its original key
- **AND** applying state or replaying a previously handled outcome causes no double damage or repeat presentation

#### Scenario: Bound a stalled receiver

- **WHEN** a reliable message would exceed 2 KiB, queued outcomes would exceed 128 entries or 16 KiB, or inbound work would exceed 64 frames or 64 KiB
- **THEN** the sender splits only between complete events, a full reliable queue ends that connection and inbound overflow requires a fresh view
- **AND** recovery presents the authoritative result and does not replay effects already covered by the baseline

### Requirement: Negotiated room socket admission

Production room connections SHALL use a binary WSS socket to an approved room origin and offer the single-use ticket and `takten.v1` as subprotocols. The selected protocol SHALL be exactly `takten.v1` before Hello. A connecting client SHALL retain at most one handshake intent and reject gameplay data. Diagnostics SHALL exclude credentials and raw protocol headers.

#### Scenario: Open on the three game hosts

- **WHEN** a web, WeChat or Douyin client opens with a valid room ticket, including a socket that opens before the adapter subscribes
- **THEN** one verified open sends one Hello, an exact binary view reaches the host and neither the URL nor emitted diagnostics contain the ticket

#### Scenario: Reject unsupported negotiation

- **WHEN** a host omits the selected protocol, returns an unexpected value, sends text or reports an asynchronous send failure
- **THEN** the connection ends once with a typed stage and safe reason, no unverified Hello or queued gameplay escapes and any pending reservation is retired

### Requirement: Truthful room transport accounting

Room sends SHALL distinguish acceptance, queued backpressure and failure. Delivery tracking SHALL count each accepted packet once. The host SHALL resume a backpressured peer only as capacity becomes available. Unobservable socket backlog SHALL be reported as unknown. An unsent reliable outcome SHALL trigger bounded recovery.

#### Scenario: Exercise every binary send result

- **WHEN** nonempty sends report positive bytes, a queued send, a drop or an exception
- **THEN** only the first two enter sent history, a drain never repeats the queued payload and the last two cannot acknowledge an unsent component
- **AND** a failed reliable result terminates that connection and the next authorized view contains its committed outcome

#### Scenario: Distinguish host capabilities

- **WHEN** one host reports zero buffered bytes, another exposes no byte counter and a Worker exhausts its per-step outbound allowance
- **THEN** the first reports zero, the second reports unknown and uses acknowledgement and state age, and the rejected Worker send counts as failed

#### Scenario: Maintain a predicted view without movement commands

- **WHEN** an authenticated player or observer receives an eight-part baseline over more than 150 ms on a host without a byte counter
- **THEN** the host can finish sending the frozen view within one second without waiting for intermediate receipts
- **AND** after installation, ordinary ping and pong headers can advance delivery while the client has no input to submit, including for distant changes
- **AND** a transport receipt cannot replace `baselineApplied`. If installation remains unacknowledged for one second after the tail, the host closes only that connection.

### Requirement: Bounded room traffic under pressure

Each room peer SHALL bound bytes, entries and queue age. Under pressure the sender SHALL prioritize control and reliable results and coalesce only replaceable state before submission. Exceeding inbound limits SHALL force resynchronization without partial publication. Exceeding reliable limits or remaining blocked for one second SHALL close the slow connection.

#### Scenario: Degrade and rebuild one peer

- **WHEN** one connection accumulates 4 KiB, exceeds 16 KiB and later falls to 2 KiB while its neighbour keeps up
- **THEN** distant updates yield first, ordinary deltas then pause, control and results keep priority and a fresh baseline precedes resumed deltas
- **AND** the healthy peer continues at its configured rate and an undrained peer closes within the stall limit

#### Scenario: Drain a transient queued write

- **WHEN** a predicted socket queues a baseline tail or delta and drains before reaching a pause threshold
- **THEN** control waits for drain, start uses the actual send tick, and the latest deferred change resumes without repeating accepted bytes or advancing the control generation
- **AND** a reset requested during the wait precedes its replacement baseline, and a permanently blocked write or missing receipt cannot leave an unbounded queue

#### Scenario: Hit queue limits independently

- **WHEN** the next item would exceed 64 inbound frames or 64 KiB per client, or 128 reliable outcomes or 16 KiB per recipient
- **THEN** each limit applies independently before retaining that item, a missed removal cannot leave an apparently current entity and the recovery view restores the authoritative result

### Requirement: Scoped room recovery and activation

Recovery SHALL use one cancellable retry budget per room and identity within the remaining grace period. A replacement SHALL validate its ticket, role, seat and Welcome against the intended match before promotion. Play SHALL resume only after complete baseline publication, event reconciliation, acknowledgement and a new control start. Terminal rejection or departure SHALL cancel outstanding work.

#### Scenario: Race a live switch with stale callbacks

- **WHEN** the current connection is active, a candidate fails its Welcome and a subsequent valid candidate succeeds
- **THEN** the failed candidate cannot displace the active view, only the successful candidate is promoted and late data or close events from earlier candidates cannot change it

#### Scenario: Recover after a cut

- **WHEN** a player loses connectivity for one to ten seconds within grace, several recovery signals coincide and the replacement receives a fragmented baseline
- **THEN** one recovery obtains a fresh ticket per attempt, the old view stays noninteractive until all fragments validate and the original seat, actor, inventory, active objects and results become visible together
- **AND** older events and held actions stay silent, newer events are released once in order and an eliminated player resumes in a result-only view

#### Scenario: Interrupt or abandon recovery

- **WHEN** a fragment times out, a player leaves during a ticket request, the host switches region or a permanent denial, expiry or match end arrives
- **THEN** an incomplete view never commits, only a recoverable failure with remaining budget can retry, and a terminal transition releases all sockets, timers, listeners and attempts even if an earlier response arrives later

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

### Requirement: Typed regional room discovery and admission

The portable room directory SHALL discover only configured regional routes and expose typed match and resume requests through the platform HTTP contract. Selection SHALL stay within the chosen region and bound owner. The server SHALL authenticate the player, enforce room and build eligibility and authorize results per match and player.

#### Scenario: Select an unavailable region

- **WHEN** a client with only the cn configuration requests global, receives a foreign discovery route or encounters a full or draining region
- **THEN** it reports the corresponding denial or availability state without following an unlisted address, submitting a foreign credential or falling back across regions

#### Scenario: Match twice under concurrent load

- **WHEN** two calls share the authenticated player, region, request ID and build while competing for the last position
- **THEN** they resolve to one reservation and fresh single-use tickets, total capacity is respected and changing the build under that request ID fails
- **AND** cancellation, an unclaimed 30-second expiry, failed creation or roster lock releases each uncommitted place once

#### Scenario: Resume or retrieve a closed result

- **WHEN** the original player resumes within grace during drain and another player requests the same seat or result
- **THEN** only the authorized player can return to the same incarnation and read that player's result, and a closed or expired seat reports closure
- **AND** a lost terminal response can be recovered from the player's persisted result after the room closes

### Requirement: Exact regional ticket and socket binding

Regional room tickets SHALL expire within their authorization window and be single-use, bound to the authenticated subject, role, region, room instance, incarnation, match, fence and owner generation. Public room URLs SHALL use the configured origin and exact room path. The server SHALL accept credentials only through the designated ticket subprotocol and select only `takten.v1`.

#### Scenario: Preserve large owner and fence identities

- **WHEN** a real ticket response carries the decimal string `18446744073709551615` in both 64-bit fields
- **THEN** both values reach the client as exact integers and re-encode identically
- **AND** a numeric value, zero, leading zero, sign, whitespace, fraction, exponent or overflow fails at the named field before a socket opens

#### Scenario: Refuse invalid targets and credentials

- **WHEN** an admission names the wrong region, path, room, incarnation, epoch or owner, or presents an expired, unbound, reused or query-string ticket
- **THEN** the connection cannot acquire a seat and the active player retains control
- **AND** an ordinary HTTP request consumes no ticket and a failed actual upgrade releases its pending seat and requires a new ticket

#### Scenario: Verify transport negotiation

- **WHEN** Web, WeChat and Douyin open an allowed room with one ticket protocol and `takten.v1`
- **THEN** each verified host observes only `takten.v1` selected, and an ambiguous offer, unapproved origin or missing required negotiation fails before play
- **AND** diagnostics omit ticket material, authorization, cookies and raw protocol headers

### Requirement: A single regional recovery deadline

Connection attempts SHALL share one cancellable budget through ticket acquisition, Upgrade, Hello and baseline installation. Failures SHALL identify the stage and safe reason. Attempts SHALL respect the remaining grace and server delay. A candidate SHALL preserve the active connection until valid promotion and require a fresh baseline before restoring control.

#### Scenario: Lose the link and receive conflicting responses

- **WHEN** concurrent recovery triggers receive a 401, then 429 or 503 with a retry delay and finally a valid response
- **THEN** one refresh and one sequence of attempts run inside the same deadline, a valid Welcome enters loading and the matching installed baseline and start restore control

#### Scenario: Terminate stale work

- **WHEN** a 403, 409 or 410 is returned, grace expires, the player leaves or a new region is selected while a ticket is in flight
- **THEN** the appropriate permanent outcome or interruption ends that operation, releases pending transports and prevents a delayed result from reopening the old room

### Requirement: Pending authenticated replication seats

A managed authenticated replication upgrade SHALL consume a valid single-use ticket and reserve bounded capacity pending Hello. Only a complete, compatible Hello for the current reservation, authenticated role, room incarnation, owner, fence, seat and policy SHALL commit membership. A failed candidate SHALL release only its own reservation.

#### Scenario: Compete for the last place

- **WHEN** two identities request the final available player place and one has a pending upgrade
- **THEN** at most one reservation holds the place, neither connection counts as a player before Hello and a repeated request for the same reservation cannot consume an extra place
- **AND** a failed upgrade, disconnect or five-second Hello timeout frees that reservation and the consumed ticket cannot be reused

#### Scenario: Leave the current player connected

- **WHEN** a replacement supplies the wrong fingerprint, an invalid role, trailing Hello bytes or an expired or superseded reservation
- **THEN** the candidate is refused, the original player can continue commanding the same actor, and seat count, readiness and committed generations are preserved

#### Scenario: Recheck the authorization boundary

- **WHEN** a ban, kick, room replacement, owner change or settlement occurs between upgrade and Hello
- **THEN** the obsolete candidate cannot join or evict any player, and the same rule holds for a pending spectator

### Requirement: Atomic control handoff on peer promotion

Successful promotion SHALL publish the seat, authenticated identity, connection and control ownership together before notifying observers. Each new controller SHALL receive a fresh control generation. Only the current connection may issue commands or initiate grace. Observers SHALL distinguish first join, replacement, loss, restoration and release.

#### Scenario: Replace a peer twice

- **WHEN** a player upgrades two candidates and the newer compatible Hello succeeds before the older candidate and the original socket close
- **THEN** both host and manager identify one current player on the original seat, one replacement is reported and the earlier candidates' commands and close callbacks have no effect
- **AND** the first command from the replacement requires the new control generation and execution start

#### Scenario: Observe a role change in an open room

- **WHEN** a policy allowing spectators promotes a player to spectator and later back to a player
- **THEN** each promotion releases the preceding role exactly once and spectator traffic cannot control a character or count toward player readiness

### Requirement: Ready roster freeze

A ready-gated room SHALL count only committed current players that acknowledged the selected content. An authorized start SHALL atomically freeze the eligible roster, retire unused reservations and expose ordered occupied and vacant seats. New entrants SHALL be refused for the rest of the match. Only a fresh authorized recovery may resume a frozen player's place.

#### Scenario: Disconnect just before start

- **WHEN** two players are required and one disconnects after indicating readiness, then a stale ready arrives
- **THEN** start fails without advancing gameplay, and the returning player must confirm readiness on the new connection before an authorized start can succeed

#### Scenario: Fill a partial roster

- **WHEN** the owner starts a 32-place match with ready players on seats 1 and 32 under a policy accepting two players
- **THEN** seats 2 through 31 are offered once to game rules as vacancies, seat zero stays reserved for the host and filling vacancies creates no extra network peers
- **AND** a late Hello, an unused entry ticket issued before start, a new identity and a duplicate start cannot change the roster

#### Scenario: Enter control after placement

- **WHEN** a frozen player receives the starting view after placement and tries to command the actor before acknowledging the baseline
- **THEN** the actor receives neutral input until a valid acknowledgement and matching scheduled start authorize the first sequence

### Requirement: Single authoritative seat expiry

The room SHALL retain one grace deadline per disconnected player and check it on every recovery boundary. Reclaim requires the same authorized identity, match and seat strictly before expiry. Loss, expiry and revocation SHALL invalidate outstanding control without resetting the actor. During drain only eligible existing players may resume before settlement.

#### Scenario: Cross the grace boundary

- **WHEN** one recovery completes just before the configured deadline and another upgrade begins before its deadline but its Hello arrives exactly at expiry
- **THEN** the first recovers the existing seat and actor with fresh control while the second is refused even if a periodic cleanup has yet to run
- **AND** expiry releases ownership once, exposes the loss to game rules and leaves the frozen place unavailable to new identities

#### Scenario: Lose a player during drain

- **WHEN** a player disconnects while another keeps the draining match alive and the disconnected player returns within grace or after settlement
- **THEN** the live match accepts only the authorized return, an eliminated player receives only the result view, and settlement rejects every subsequent promotion

### Requirement: Committed capsule pose history

A room SHALL retain a bounded, tick-addressed history of completed poses from placement onward. Samples SHALL identify network actor, life and continuity segment. A fractional sample SHALL interpolate only consecutive observations of the same living identity within one segment. Missing, retired or uncommitted observations SHALL never supply a fabricated target.

#### Scenario: Interpolate a moving capsule

- **WHEN** one actor moves from X = 2 to X = 4 between two committed ticks, the owner reuses its input storage and the host asks for fraction 64 of 256
- **THEN** the sampled centre is X = 2.5, discrete properties come from the earlier observation and an exact tick remains available without a successor

#### Scenario: Lose continuity

- **WHEN** a target teleports, dies, respawns, leaves a hole or reuses a slot between adjacent samples
- **THEN** a fractional query spanning the break yields no interpolated target for that slot and other continuous actors remain eligible
- **AND** a formerly valid historical pose cannot hit a currently dead or replaced actor

#### Scenario: Wrap, fail and restore

- **WHEN** a 16-column history wraps, a step fails, or a checkpoint replaces the timeline at the same tick
- **THEN** overwritten and failed ticks are unavailable, a rejected write preserves earlier columns and a replacement timeline exposes only reconstructed history from its own run

### Requirement: Server-bounded historical view time

At 60 Hz, a command executing at tick t SHALL select target time from committed history through H = t − 1, limited to the last twelve steps and at most 200 ms. The server SHALL constrain the requested tick and 1/256 fraction using trusted delay, approved interpolation allowance, measured input wait and jitter. It SHALL record the decision and expose clipping and fallback reasons.

#### Scenario: Check both limits

- **WHEN** H is 120, the approved age window reaches 200 ms and requests land at 108, one fraction earlier and exactly 120
- **THEN** 108 is admissible, the older request is clipped to 108 and the newest request is also subject to the approved minimum age
- **AND** no chosen time exceeds 120 or uses a thirteenth step

#### Scenario: Prevent a second latency adjustment

- **WHEN** round trip is 100 ms, approved interpolation is 50 ms, measured wait is one step and a player requests H minus ten ticks at 60 Hz
- **THEN** the chosen time equals the requested instant and the shooter retains the current authoritative firing pose

#### Scenario: Recover an uncertain clock

- **WHEN** the request is missing, in the future or uncalibrated, or the actor is controlled by the server
- **THEN** an uncertain client uses a bounded trusted estimate or the latest available boundary with a reason, and a server actor uses H
- **AND** replay at a different network delay reproduces the recorded decision, target order and simulation projection

### Requirement: Atomic group reservation in a compatible room

A managed directory SHALL support reserving one place per distinct authorized member of a bounded group in one compatible room. It SHALL bind a request to its region, build, opaque allocation criteria, membership revision and identities. Capacity and readiness checks SHALL treat the group as indivisible before start. Each member SHALL obtain and use only their own admission.

#### Scenario: Race for the final places

- **WHEN** an authorized pair and a single applicant compete for two remaining places with the same selection criteria
- **THEN** either the pair reserves both or the single applicant leaves one available, the pair never splits across rooms, and existing commitments and pending handshakes count exactly once

#### Scenario: Retry or change a reservation

- **WHEN** identical requests arrive concurrently and a later request reuses the key with changed members, build or allocation criteria
- **THEN** identical requests share one reservation and deadline, the changed request fails and no applicant can acquire another member's credential
- **AND** duplicate, unauthenticated or already committed identities cannot consume additional places

#### Scenario: Commit only complete groups

- **WHEN** one member has joined a waiting room and another fails preparation, cancels, disconnects before freeze or reaches the reservation deadline
- **THEN** an incomplete group cannot enter the frozen roster, its waiting claims are released once on cancellation or expiry, and unrelated reservations survive
- **AND** a late handshake cannot restore cancelled capacity or eject another player

#### Scenario: Lose one connection after start

- **WHEN** the complete ready group freezes successfully and a member then loses connectivity
- **THEN** the frozen mapping survives, only that identity enters individual recovery and a stale group cancellation cannot remove any member

### Requirement: Observation and reactivation of an owned seat

An opted-in authoritative room SHALL be able to suspend actor control while retaining a frozen seat, project a permitted observation view and later activate a fresh actor life for that owner. Each transition SHALL invalidate stale input and private state. Activation SHALL require an installed baseline, a fresh control generation and an explicit start.

#### Scenario: Observe then regain control

- **WHEN** a seat enters observation, reconnects and subsequently receives a new controlled life
- **THEN** the observer receives only authorized fields, cannot command the observed actor and gains control once after installation and acknowledgement
- **AND** delayed commands, interpolated poses and actions from the previous life cannot affect the new one

#### Scenario: Resolve competing terminal transitions

- **WHEN** authorization ends, a match closes or the owner departs before activation
- **THEN** pending control is cancelled, the prior view is retired, and a late baseline or old connection cannot reactivate that seat

### Requirement: Identified subshapes in committed pose history

An authoritative room SHALL be able to record a bounded set of uniquely keyed upright capsules per actor at each committed boundary. Sampling SHALL preserve actor, life, continuity segment and subshape identity, use one server-approved instant across the set and support actors with a single shape. A failed write SHALL leave previous history intact.

#### Scenario: Distinguish shapes in motion

- **WHEN** one actor has two shapes moving by different offsets between consecutive commits and their submission order reverses
- **THEN** a half-step sample interpolates each centre and its dimensions by matching key, and the nearest intersection identifies both the actor and shape independently of submission order

#### Scenario: Lose a shape or continuity

- **WHEN** a shape disappears, the actor changes life or its segment breaks between adjacent commits
- **THEN** the sampler omits every discontinuous pair at fractional time, preserves other eligible shapes and never carries a missing shape forward
- **AND** an exact observation is available only from its own tagged boundary

#### Scenario: Exhaust and restore history

- **WHEN** a commit duplicates a shape key or exceeds the declared shape budget, then a checkpoint replaces the timeline
- **THEN** the failed commit reports its actor and cause without publishing partial history, and only the reconstructed matching prefix is available after restore
- **AND** inspection reports capacity, occupancy and bytes including shape storage

### Requirement: Predicted input production and display time

A local command SHALL use a single normalized, quantized intent for prediction and transmission and carry the last successfully displayed remote tick and fraction associated with the action. Valid actions SHALL be eligible for feedback on the first drawable frame and transmission in the frame of commitment. Local devices, authenticated seats and actor identities SHALL remain independent.

#### Scenario: Compare slow and fast displays

- **WHEN** 30 Hz and 120 Hz clients play a 60 Hz match over 20 to 120 ms lossless round trips, including frames with two or zero simulation steps
- **THEN** the triggering command is submitted once without an extra collection interval, and a zero-step preview advances at most one collision-constrained display step
- **AND** at least 99% of eligible actions respond on the first drawable frame with p95 added feedback latency at most 2 ms relative to the same offline trace

#### Scenario: Capture a displayed instant across a failed draw

- **WHEN** the last displayed remote sample was tick 83 and a half, a later draw fails and a previewed action commits after another successful draw
- **THEN** the action carries tick 83 and fraction 128, and its normalized intent contains no raw camera, device or local layout data

### Requirement: Feedback from consumed command depth

A predicted client SHALL adjust only input production cadence from fresh post-consumption queue depth and matched timing samples. It SHALL target one to two queued steps, bound ordinary correction to one percent and sustained correction to three percent, and reset calibration on a timeline change. Display time SHALL advance monotonically within a timeline.

#### Scenario: Distinguish in-flight commands from a full queue

- **WHEN** many commands are unacknowledged but the host reports zero contiguous commands after consumption, then reports a sustained surplus
- **THEN** production first accelerates and then slows within the limits, while fixed step duration, weapon cadence, render rate and pointer gain remain independent

#### Scenario: Cross a clock wrap and suspend

- **WHEN** paired timestamps cross the 32-bit millisecond boundary, an unmatched echo follows and the client returns from suspension
- **THEN** the valid estimate remains continuous through wrap, stale feedback cannot drive the controller, and new timing must lock before the resumed view is trusted

### Requirement: One outcome per predicted action

A client SHALL merge preview, prediction and authoritative results by room incarnation, actor, control generation, originating input and action kind. Every pending action SHALL resolve as accepted, rejected, expired or cancelled. Only authoritative results SHALL establish damage, eliminations, contested inventory or final statistics.

#### Scenario: Bind preview and automatic fire

- **WHEN** an initial press is previewed, held across multiple eligible shots and acknowledged with several impacts per shot after reconciliation
- **THEN** each actual firing sequence produces one local sound and recoil, individual traces retain their pellet identities and each authoritative impact applies once

#### Scenario: Reject, delay and recover

- **WHEN** a preview is rejected, an unpredicted action is accepted, a release is confirmed after its origin step and a recovery baseline absorbs older events
- **THEN** reversible rejected effects clear, a fresh missed cue plays once, flashes older than 150 ms stay suppressed and the released object binds to its original action
- **AND** eviction of a visual key, a repeated result or a previous connection cannot replay consumed effects or revive a cancelled action
