# Proposal

## Why

A game that needs an authored layout, navigation and a physics module must finish loading before players can join. The synchronous room builder cannot run the scoped game launch or bind a projection to the resulting host.

## What Changes

- Allow a replication room to prepare one game App and bind it to its host before admission.
- Resolve server simulation dependencies from the selected build, with room-local file and WASM access and explicit warm-up.
- Release the reservation and all partial resources on failed load, cancellation or drain.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Make scoped App preparation and binding part of creating a room.
- `module-build-packaging` — Resolve a headless room's simulation inputs consistently across development and packaged servers.

## Impact

Multiplayer P0. Extend `@takten/server` room boot and reuse `@takten/build/runtime` and `@takten/platform/headless`. Exercise Frostline's relay map through the server entry. The server launcher owns process readiness and signal handling.
