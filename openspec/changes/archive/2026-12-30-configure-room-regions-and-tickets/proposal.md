# Proposal

## Why

A player who reconnects must reach the authorized room in the selected region. Today games must combine split ticket decoding, platform sockets and template-specific origin validation themselves.

## What Changes

- Compile trusted HTTPS and WSS origins once per region, validate host registrations and provide typed discovery, match and resume operations.
- Issue short-lived, single-use tickets bound to authenticated reservations and the active room owner. Use one connection budget through a usable baseline.
- Share public URL construction, exact integer encoding and redacted server configuration across the bundled host, split client and starter.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Bind discovery, admission, ticket exchange and recovery to one region and player.
- `module-build-packaging` — Publish checked public origins and diagnose incompatible or sensitive configuration.

## Impact

Multiplayer P0. API client, server, tools-host, build and the fullstack starter share the regional contract. Frostline enables `cn` first. Coordinate with authenticated seat promotion, transport recovery and `serve-bundled-room-games`.

## Non-Goals

Region selection grants no authority to move a running room. Additional regional deployments, fleet management, operator endpoints and game-specific scoring are outside this change.
