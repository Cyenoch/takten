# Verify layered 2D effects in a dedicated 3D example

## Why

Sprite effects can share a scene with trails, lights, distortion and multiple views. Artists need to reproduce ordering and budget failures under real composition pressure.

## What Changes

- Define inspectable quality and ordering outcomes for layered planar outputs in a mixed scene.
- Compare authored, replayed and shipped compositions in a new standalone 3D example with repeatable load controls.

## Capabilities

### Modified Capabilities

- `system-particle-programs` — Define inspectable quality and ordering outcomes for layered planar outputs in a mixed scene.
- `module-editor-launcher` — Compare authored, replayed and shipped compositions in a new standalone 3D example with repeatable load controls.

## Impact

P2. Particles, effect inspection, Pixi composition and a dedicated 3D project. This change can proceed independently.
