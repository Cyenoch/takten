# Proposal

## Why

A transaction could report success after PostgreSQL rolled back. Concurrent Workers, stale leases and in-flight editor requests could publish inconsistent game state.

## What Changes

- Honor transaction outcomes, isolate engine SQL naming and enforce integer limits.
- Make D1 object publication and removal atomic with game records. Restrict arbitrary Effect callbacks to interactive transactions.
- Fence idempotency claims and capture only committed SQLite state.
- Use one migration policy at build and startup and verify concurrent D1 migrations.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` covers committed database state and migration consistency.

## Impact

Changes the server database and storage adapters, editor checkpoints and migration compiler. Existing migration histories remain valid.
