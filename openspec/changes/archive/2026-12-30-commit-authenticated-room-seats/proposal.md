# Proposal

## Why

A replacement socket can currently take a room seat before its game handshake succeeds. This lets a failed connection change the roster or start a match.

## What Changes

- **BREAKING** Commit managed authenticated replication seats at successful Hello and report control changes separately from joins.
- Allow a match to start with an explicit ready roster, expose vacant seats and lock membership at start.
- Use one grace deadline for the assigned identity, including replacement races and draining rooms.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Coordinate reservations, promotion, ready rosters and control handoffs across the manager and world host.

## Impact

Multiplayer P0. `@takten/server` and `@takten/net` share the promotion boundary. Coordinate waiting timeouts with `discipline-authoritative-room-ticks` and ready/start control records with `replicate-authoritative-player-inputs`. Games assign characters and decide how to fill vacancies.
