# Proposal

## Why

Short presses can start and finish between fixed steps. Players need immediate feedback and one final outcome even when the host corrects their position, rejects an action or changes control.

## What Changes

- Preview routed actions without consuming them. Feed the same quantized intent to prediction and transmission.
- Reconcile the newest local checkpoint by replaying a bounded command suffix and correct one shared display pose.
- Align local production with remote consumption, bind actions to displayed time and merge previews with authoritative outcomes.

## Capabilities

### Modified Capabilities

- `system-input-seats` — Expose a read-only preview of pending mapped input at the local seat.
- `system-ecs-determinism` — Isolate bounded local replay and spatial display correction from simulation.
- `module-server-rpc-storage` — Discipline input timing and reconcile action feedback by stable identity.

## Impact

Multiplayer P0. Extend `@takten/input`, `@takten/net` and `@takten/transform`. Adopt `record-spatial-pointer-and-camera-samples`, `compile-scene-presentation-bindings` and `predict-static-character-motion-3d`. Consume the declaration and wire contracts in `declare-predicted-worlds` and `replicate-authoritative-player-inputs`. Remote interpolation policy belongs to `prioritize-and-interpolate-remote-actors`.
