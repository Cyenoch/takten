# Proposal

## Why

Listeners need to distinguish height, depth and changes in enclosure even when two cues have the same stereo pan. A single event should drive multiple synchronized clips and use a committed surface identity when selecting content.

## What Changes

- **BREAKING** Require a full rigid basis for submitted spatial listeners and expose angular and height measurements.
- Add per-voice filter, send and binaural capabilities, blended acoustic areas, aperture hints and smooth obstruction.
- Add conditional, independently varied layers with shared localization and transport control.
- **BREAKING** Extend cast results and the physics image with numeric collider tags and publish the current ground tag on controllers.

## Capabilities

### New Capabilities

### Modified Capabilities

- `system-audio-mixing` covers listener coordinates, acoustic routing and composite playback.
- `system-physics3d` covers surface identity on casts and supports.

## Impact

Audio contracts, device graphs, presentation playback, scene authoring, 3D physics queries, controller state, Rapier snapshots and generated reference pages change together. Projects choose the meaning of numeric tags. Existing submitted poses need up and forward vectors. Rebuild snapshots after the schema change.
