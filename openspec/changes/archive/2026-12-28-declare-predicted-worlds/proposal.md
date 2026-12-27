# Proposal

## Why

A room host and a player must agree on the meaning of each byte before play starts. A game author should declare a command, a private checkpoint, public fields and event order once and see incompatible changes during a project check.

## What Changes

- Add `definePredictedWorld` to `@takten/net`. Derive the replication plugin, fixed layouts, registration order, rate plan, byte costs and compatibility fingerprint from one shared declaration.
- Bind each running host or client to its own state. Give gameplay one input projection and one visibility decision per recipient.
- Expose each committed client checkpoint with its matching public entities so presentation can retire events when an actor leaves view between rendered frames.
- Rotate equally prioritized public changes per recipient so a full packet of moving actors cannot permanently exclude the others.
- Keep sparse component transfers within each recipient's capacity and preserve turns through repeated exchanges. Let unrelated components and spare rows use the remaining packet space. Honor ordered delivery across simulated and underlying connections.
- Check both roles against the selected project revision before startup and report field-level failures through the existing audit.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Define portable prediction contracts and isolated bindings for replicated worlds.
- `module-build-packaging` — Check protocol compatibility, byte limits and role-specific dependencies across targets.

## Impact

Multiplayer P0. Freeze this API and the packet contract in `replicate-authoritative-player-inputs` together. Net owns declaration semantics, build and CLI expose diagnostics, and the shared Frostline entry supplies the first spatial profile.

## Non-Goals

Transport management, character physics, clock control and visual reconciliation have separate owners. Offline recording and input-synchronized games use their existing declarations.
