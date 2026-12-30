# Proposal

## Why

A developer should be able to start a game server, serve the game API and stop the process after active rooms settle with one entry point. The starter currently owns its own signal handlers and waits indefinitely after reporting its address.

## What Changes

- Add `runRoomServer` to the Bun host. Share one room manager between the directory, HTTP routes, WebSocket upgrades and shutdown.
- Report readiness after dependency and scene preparation. Keep existing matches reachable throughout bounded maintenance and signal drain.
- Move the fullstack starter and Frostline onto the runner and retain `createBundledServer` for custom composition.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Coordinate boot, public health, admission, settlement and process completion.
- `module-cli-mcp` — Supply a runnable starter, a verified development readiness signal and consistent startup diagnostics.

## Impact

Multiplayer P0. Server composes `prepare-scoped-game-rooms`, `configure-room-regions-and-tickets`, the seat and tick contracts. The CLI starter and build proxy consume the same lifecycle as the bundled game entry.

## Non-Goals

The runner owns process lifetime. Room preparation, game rules, database schema, transport buffering, deployment routing and container generation have separate owners.
