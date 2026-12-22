# Play recorded history without replacing it

## Why

Pausing at 153, rewinding to 49 and pressing F9 currently removes 104 recorded steps. The current last-frame requirement explicitly directs this behavior, which prevents repeatable inspection.

## What Changes

- **BREAKING** Make ordinary historical playback, stepping and seeking read-only. Stop at the recorded end and offer a distinct return to the live session.
- Require explicit takeover for alternate gameplay. Preserve the original and allow one current attempt with a clear way back.
- Keep sandbox experiments, promotion, divergence, faults, restricted modes and pending work under one session action policy.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-playtest-replay` Replace the discard-on-resume rule and specify continuous playback, takeover, edit scopes and return to the original.

## Impact

Changes Editor play session behavior, commands and keyboard actions. The timeline retains the source and attempt independently. `redesign-playback-controls` presents those actions in the viewport.

Requires `repair-replay-seek-and-live-handoff`.
