# Local camera motion controls

## Why

Rapid effects need a way to maintain shake intensity without accumulating it. Cinematic camera motion also needs to progress during a simulation hold.

## What Changes

- Add a minimum-trauma request and a per-camera trauma ceiling.
- Let each camera select the presentation clock for local motion.

## Capabilities

### Modified Capabilities

- `system-camera-viewport` gains local camera motion controls.
