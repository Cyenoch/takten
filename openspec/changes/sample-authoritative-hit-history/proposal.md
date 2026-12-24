# Proposal

## Why

A moving target can leave the player's displayed sight line before the host consumes a shot. The host needs bounded access to the target pose the player saw while retaining authority over the shot and cover.

## What Changes

- Record committed capsule poses in a bounded room history and sample eligible lifetimes at fractional ticks.
- Constrain requested time using server evidence and record the selected instant for replay.
- Resolve nearest historical intersections against current static obstruction in deterministic order.

## Capabilities

### Modified Capabilities

- `module-server-rpc-storage` — Select and retain a reproducible server-approved view of past targets.
- `system-physics3d` — Combine analytic capsule hits with committed static queries and explicit tie rules.

## Impact

Multiplayer P0. `@takten/net` owns history, `@takten/math` owns geometry and `@takten/physics3d` supplies the committed queries from `add-nonallocating-spatial-queries`. Consume displayed time from `reconcile-local-input-and-presentation`. Weapon eligibility, damage, projectiles and visibility remain game rules.
