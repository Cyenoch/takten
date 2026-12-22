## ADDED Requirements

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
