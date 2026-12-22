## ADDED Requirements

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
