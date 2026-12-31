# Proposal

## Why

Takten can bake directional shadows and diffuse probes from model data. Today authors must write tool scripts to collect scene transforms, run the bakers and see the result in place.

## What Changes

- Bake one selected directional light or probe volume from explicit stationary inputs in the accepted scene.
- Compare the result in the edit viewport, cancel it or save the reviewed output through the existing project asset workflow.
- Reuse the current media bake cache when only emitters change.

## Capabilities

### Modified Capabilities

- `module-content-assets` — Derive a reproducible lighting output from resolved scene inputs using the existing offline bakers.
- `module-editor-launcher` — Preview and save that output in context.

## Impact

The editor and media tools connect existing scene, bake and asset operations. The two output types keep their current runtime contracts. Projects retain control over probe registration and asset delivery.
