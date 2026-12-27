# Proposal

## Why

A spectator can lose access to their own combat history when a room stops sending personal prediction events. Players need to read a completed part of a match while their teammate is still playing and recover it after reconnecting.

## What Changes

- Support an optional opaque page selector on authenticated regional result reads. Preserve the existing pending and final result responses for ordinary reads.
- Let a game authorize and return an individual completed page before settlement and retrieve it after room teardown.
- Use this path for Suncrest's private per-life damage history in regional play and provide equivalent access through its local development session.

## Capabilities

### New Capabilities

### Modified Capabilities

- `module-server-rpc-storage` gains authenticated, game-defined match result pages.

## Impact

The public surface spans the room directory in `@takten/api-client` and the authenticated handlers in `@takten/server`. Suncrest owns page selection, disclosure, persistence and presentation. Its existing offline view and the prediction transport keep their current roles.
