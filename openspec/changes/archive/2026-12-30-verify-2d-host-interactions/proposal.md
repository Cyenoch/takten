# Verify 2D controls, text and cameras across hosts

## Why

A matching state hash can hide misaligned touch targets, missing glyphs, a one-pixel camera jump or stale focus after a host interruption.

## What Changes

- Keep TSX controls, localized text, portraits and modal focus usable across host geometry and lifecycle changes.
- Preserve touch ownership, cancel interrupted gestures and prevent duplicate actions on resume.
- Align presented pixel views, input picking and scene overlays through split views and display changes.

## Capabilities

### Modified Capabilities

- `system-ui-focus` — Keep TSX controls, localized text, portraits and modal focus usable across host geometry and lifecycle changes.
- `system-input-seats` — Preserve touch ownership, cancel interrupted gestures and prevent duplicate actions on resume.
- `system-camera-viewport` — Align presented pixel views, input picking and scene overlays through split views and display changes.

## Impact

P2. UI, text, input, camera, platform adapters and cross-host interaction fixtures. This change can proceed independently.
