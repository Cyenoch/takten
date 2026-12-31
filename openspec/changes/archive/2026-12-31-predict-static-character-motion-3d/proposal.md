# Proposal

## Why

Players need immediate movement against solid cover while an authoritative command is in flight. Replaying every character and the full physics image on each correction exceeds the frame budget.

## What Changes

- Expose a scoped static capsule predictor using the same movement rules as the authoritative character.
- Bind it to an immutable collision revision and keep its scratch resources separate from live simulation and editing.
- Share committed fixed solids between eligible capsules on the same device. Reuse an identical predicted sweep during the authoritative step and resolve live contacts there.
- Qualify placement, repeated correction, collision parity, native resource lifetime and replay cost.

## Capabilities

### Modified Capabilities

- `system-physics3d` — Predict one character against committed fixed geometry using an explicit checkpoint.

## Impact

Multiplayer P0. Extend `@takten/physics3d` and `@takten/physics3d-rapier`. Build on `add-nonallocating-spatial-queries` and exercise controller movement through the public service. Dynamic support, push interactions and combat policy stay with the full simulation.
