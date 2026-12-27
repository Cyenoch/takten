# Proposal

## Why

A high viewpoint can expose an entire environment while a second camera needs detail inside one small region. Loading every mesh up front wastes memory, and preparing only the current picture leaves unseen materials, effects and sounds to stall their first use.

## What Changes

- Compile stable spatial chunks, instance groups, interior zones and openings from resolved presentation parts. Preserve exact sources and support authored geometric levels of detail (LODs) and continuous terrain edges.
- Select detail by projected error and distance with hysteresis. Combine prefetch requests across views, bound memory and active loads, and replace complete representations atomically. **BREAKING** Remove `ResidencyPolicy.maxQueuedGroups` so a burst of model requests can wait for `maxLoads` permits.
- Cull interiors conservatively per view. Select and fade shadow casters independently. Coordinate the camera's far plane, bounded rays, shadow reach, sky and atmospheric fog in one displayed sample. Expose the active horizon fade to spatial shaders that composite their own color.
- Let projects prepare a declared set of model, material, particle and sound variants before use. Return scoped evidence for the selected devices and revisions. Expose cancellation, invalidation and failures through public interfaces.
- Qualify the result in a neutral multi-view environment against uncapped draws, with delayed data, rollback, first use and device replacement.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs` — Resolve spatial membership, bounds and opening topology by stable part.
- `module-build-packaging` — Deliver validated terrain, level dependencies and preparation sets by target.
- `module-content-assets` — Own cancellable demand, bounded residency and complete generation changes.
- `system-camera-viewport` — Publish dynamic range and projection together.
- `system-3d-rendering` — Select geometry, visible interiors, lighting, shadows and atmosphere per view.
- `system-rendering-shaders` — Bind environment parameters, qualify declared variants and report first-use work.
- `system-particle-programs` — Prepare selected programs and outputs without advancing a play.
- `system-audio-mixing` — Prepare sound pools against the active output without starting voices.

## Impact

P1 #16 covers B2, B4 and B5 (REQ-006 through REQ-009 and PERF-008). It builds on #04 retained resources, #05 linear view processing and #06 surface coverage. It consumes #02 presentation bindings and #09 particle outputs. Scene, asset, camera, graphics, render, particle, audio and build owners extend their existing interfaces together. Adoption is opt-in. Projects choose their camera motion, content, thresholds and budgets.

## Non-Goals

Simulation streaming, physical or navigation simplification, gameplay visibility, automatic mesh reduction, skeletal reduction and voxel material authoring are outside this change.
