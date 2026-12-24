# Proposal

## Why

An opening socket can accumulate commands, and a dropped send can be counted as delivered. Slow or interrupted connections need finite queues and a clear point at which the original player can resume.

## What Changes

- Require the negotiated room protocol before sending Hello and bound inbound, pending and reliable data.
- **BREAKING** Report transport acceptance and unknown backlog explicitly across all transport implementations.
- Coordinate one cancellable recovery attempt at a time, with a fresh ticket and an atomic baseline before control resumes.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Bound room socket traffic, account for actual sends and restore authorized control through one recovery lifecycle.

## Impact

Multiplayer P0 covers transport and cancellation. P1 completes baseline recovery and P2 qualifies repeated stalls and host changes. `@takten/platform`, `@takten/api-client`, `@takten/net` and `@takten/server` share the contract. Coordinate ticket validation with `configure-room-regions-and-tickets`, seats with `commit-authenticated-room-seats` and baseline encoding with `replicate-authoritative-player-inputs`.
