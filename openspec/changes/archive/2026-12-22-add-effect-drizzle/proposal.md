# Proposal

## Why

Game servers currently duplicate row types and field mappings in handwritten SQL. Developers need typed queries that compose with the same Effect services on Bun and Workers.

## What Changes

- Add opt-in Drizzle Effect entry points for Bun SQLite, Bun PostgreSQL and Cloudflare D1.
- Share the active SQL connection and expose D1 atomic batches with explicit transaction limits.
- Specify how game schemas, generated SQL and existing migrations fit together.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` gains typed server queries and driver-specific atomicity guarantees.

## Impact

The server package gains an optional Drizzle peer. Game server code can replace manual row projections incrementally. Existing databases and client APIs require no migration.
