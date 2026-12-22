## ADDED Requirements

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
