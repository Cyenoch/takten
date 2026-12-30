# Proposal

## Why

Aiming through a moving split-screen camera must use the picture the player saw. Recomputing an aim point during replay depends on a local view that a server may never draw.

## What Changes

- Apply calibrated, collision-limited impulses to spatial cameras and report frustum entry and exit by subject and view.
- Distinguish offscreen projections from points behind the camera. Record a clipped ray or plane point for each opted-in seat.
- **BREAKING** Enabling `worldPointer3D` selects a signed v5 layout shared by local input, recording, networking and tools. Existing 2D-only layouts retain v4.

## Capabilities

### Modified Capabilities

- `system-camera-viewport` — Publish the final spatial shot, projection classification and visibility edges.
- `system-input-seats` — Sample the winning displayed view and validate the optional spatial record.
- `module-playtest-replay` — Consume the captured bytes through headless playback, history, injection and network correction.

## Impact

Depends on #02 `compile-scene-presentation-bindings` for World and source lifetime. Camera, render, input, replay, net, server, editor and CLI consumers adopt the same layout. Migrate Frostline pointer aiming and re-record opted-in fixtures.

P0 #10 · F1–F2 · REQ-027, REQ-028, PAIN-002. REQ-031 consumes the published projection in #11.

## Non-Goals

Touch release vectors, gesture transfer, HUD widgets and gameplay hit authorization are separate responsibilities. Camera motion stays local.
