# Proposal

## Why

A room's walls, furniture and roof can share a visibility group while belonging to different prefab branches. Isolating one branch hides the other parts needed to edit the room in context.

## What Changes

- Let authors isolate the selected drawable's resolved `VisibilityRange3D.chunk` in the 3D edit viewport and return to the preceding visibility settings.
- Use that scope for drawing, picking, framing and model demand. Keep ordinary prefab ownership and save behavior.

## Capabilities

### Modified Capabilities

- `module-editor-launcher` — Inspect one authored visibility group across branches and repeated prefab instances.

## Impact

Extend the editor's existing Solo operation. Group membership comes from the resolved scene. The change needs no world partition format, new runtime index or change to streaming policy.
