# Proposal

## Why

A room that sleeps for one step after each update loses time as work increases. Waiting players also need handshake and timeout processing while gameplay is stationary.

## What Changes

- Schedule fixed steps against absolute deadlines and bound each turn's catch-up work.
- Keep replication traffic alive during waits, publish each successful tick and coalesce replaceable snapshots.
- Report sustained lag, suspend new room allocation and drain an overloaded host.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Pace managed replication rooms and keep their network time advancing.
- `system-ecs-determinism` — Run an explicit integer quota in the existing App loop and account for successful steps.

## Impact

Multiplayer P0. `@takten/server` drives `@takten/core` and the existing `@takten/net` replication session. Qualify a 60 Hz simulation and 30 Hz state stream through the bundled entry and cover rollback and Worker consumers of the shared boot path.
