# Proposal

## Why

A paired Web playtest currently treats a second match as an attempt to recover the first. An early return can disconnect the other player, and a closed room can leave both result screens unusable.

## What Changes

- Let a game confirm the end of each player's participation and request a cancellable rematch through the paired development host.
- Keep both views mounted, allow focused result and lobby input, and hold new matchmaking until both players agree on a matchmaking pool and both old connections close.
- Report incompatible pool choices to both players so each can change their choice before a ticket is issued.
- Preserve each authenticated player across rounds and check the new room, seats, protocol and readiness independently for each round.
- Let a focused player cancel a pending assignment and requeue after the game confirms its release, including when matchmaking rejects one player's choice.

## Capabilities

### Modified Capabilities

- `module-playtest-replay` — Coordinate settlement, recovery and subsequent rounds in a paired local playtest.

## Impact

`@takten/platform` declares the optional host contract. `@takten/build` supplies it to paired Web views and publishes their phases through the existing CLI and MCP status path. The game owns results, queue policy and real admission.
