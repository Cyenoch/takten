# Proposal

## Why

A developer needs to see two players control different actors in the same real room and recover one connection while the other keeps playing. Opening two ordinary tabs can reuse one identity and hide a seat replacement.

## What Changes

- Extend `takten dev` with `--room-peers 2` and bounded MCP operations to launch, observe and close the same local playtest.
- Serve a paired view with separate game instances, logins and input focus through the existing loopback backend and WebSocket proxy.
- Report the actual room, protocol, seat and readiness for A and B. Invalidate old routes and release resources on cancellation or restart.

## Capabilities

### Modified Capabilities

- `module-cli-mcp` — Validate launch options, identify the selected revision and own the development session.
- `module-playtest-replay` — Exercise independent controls and recovery with the existing observation permissions.

## Impact

Multiplayer P0. CLI, build, the project backend and the Web game entry cooperate through `serve-bundled-room-games` and the regional admission contract. The first end-to-end check runs a Frostline duel.

## Non-Goals

Network fault profiles, timeline analysis, load generation and remote control are separate work. Shipping games need no development controls.
