# Proposal

## Why

A mostly static scene repeatedly composes transforms and stores a full image for every rollback slot. The audited 2,499,084-byte image would cost about 143 MiB for 60 full copies before temporary storage.

## What Changes

- Detect actual local and hierarchy changes, including direct column writes, and recompose only affected branches.
- Attribute row and image costs, migrate eligible rare data to bounded sparse storage, and share identical pages across local history.
- **BREAKING** Version changed simulation layouts and regenerate matching checkpoints and recordings. Keep full images independently loadable within their version.

## Capabilities

### Modified Capabilities

- `system-ecs-determinism` — Observe raw writes, interpolate dirty subtrees and publish byte-exact, budgeted rollback history.
- `module-playtest-replay` — Inspect history costs and reproduce corrections, forks and checkpoint exports.
- `system-physics3d` — Preserve a complete solver image and immediate query and event parity across storage modes.

## Impact

P0 Wave 1, change 03, A2, PERF-002 and PAIN-004. Requires change 01 measurements and coordination with change 02 on source layout. ECS, transform, net, physics, replay, server and editor checkpoint consumers share a version boundary.

## Non-Goals

This excludes network delta protocols, lossy compression, simulation culling, a second Arena and changes to solver semantics.
