# Proposal

## Why

Players need immediate local input and an authoritative account of what the room executed. Assigning entity ownership to a player lets that player submit state and can suppress the host's corrections.

## What Changes

- Add a fingerprinted input mode to the existing replication session. Keep entities host-owned and exchange bounded command batches, controls, private checkpoints and public component changes on one connection.
- Confirm consumed or substituted commands at the committed step. Deliver filtered outcomes in order and install a complete recovery view atomically.
- Record the actual inputs and decisions needed to reproduce authoritative play. Exercise both directions with exact packet fixtures and two authenticated clients.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Define packet direction, validation, acknowledgments, recipient filtering, resource limits and baseline recovery.
- `system-ecs-determinism` — Consume commands at fixed boundaries and reproduce committed input decisions.

## Impact

Multiplayer P0. `@takten/net` implements the wire side of `declare-predicted-worlds`. The room manager supplies committed seats and step quotas. The client predictor consumes validated checkpoints. Frostline supplies the first command, checkpoint and event fixtures.

## Non-Goals

The game owns combat rules. Connection retries, hit history, visual correction and advanced interest scheduling are separate changes. Existing component owners, claims, spectators, lockstep and rollback remain supported.
