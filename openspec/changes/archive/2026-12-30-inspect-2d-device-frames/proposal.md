# Trace slow device frames back to 2D content

## Why

A device can exhibit a long frame that a desktop replay never reproduces. Developers need to inspect the original device work beside the input recording.

## What Changes

- Capture a bounded host trace with frame, step, resource and render ownership, then open the matching replay.
- Navigate from a device spike to the responsible system, draw, entity, material or upload with explicit evidence gaps.

## Capabilities

### Modified Capabilities

- `module-playtest-replay` — Capture a bounded host trace with frame, step, resource and render ownership, then open the matching replay.
- `module-editor-launcher` — Navigate from a device spike to the responsible system, draw, entity, material or upload with explicit evidence gaps.

## Impact

P2. Debug history, Play capture, authorized development sessions and editor performance tools. Work can start independently. Final integration consumes `measure-2d-gameplay`.
