# Rehearse actions on the game clock

## Why

Pose scrubbing omits gameplay events, sound and secondary motion by design. Authors need a controlled way to verify the exact steps of a hit against a real target.

## What Changes

- Offer isolated action trials with aligned hit volumes, motion, inputs, event tracks and feedback.
- Replay interruptions, hit stops and corrections with the same target and project state as the original trial.

## Capabilities

### Modified Capabilities

- `module-editor-launcher` — Offer isolated action trials with aligned hit volumes, motion, inputs, event tracks and feedback.
- `module-playtest-replay` — Replay interruptions, hit stops and corrections with the same target and project state as the original trial.

## Impact

P1. Animation workspace, Play sandbox, physics overlays and replay evidence. This change can proceed independently.
