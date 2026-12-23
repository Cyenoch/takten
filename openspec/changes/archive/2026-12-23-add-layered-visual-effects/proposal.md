# Proposal

## Why

An elimination in Frostline needs a readable impact, an unfolding silhouette and a fading trail of fragments. The game currently animates debris in code. Authors can tune a particle recipe in isolation, but cannot inspect the timing, placement, cost and final picture of the whole event in one place. Spatial scenes need the same control over textured surfaces and rigid models as the camera moves.

## What Changes

- Introduce one editable, finite `.vfx.json` composition. A game plays it at an origin with a seed and can cancel the entire instance. Each layer binds a reusable source to a time interval, placement and visual curves.
- Support planar particle layers and opt-in spatial effects using existing 3D drawables. A circular or elliptical array can orient and stagger copies with bounded, seeded variation. An author can keep the center clear at every quality tier.
- Use the shared timeline for playback and silent, repeatable scrubbing. Extend the particle workspace with layer editing, isolation and cost inspection through the game's playback path.
- Make control of elapsed time, budget pressure, content replacement, cancellation and view ownership explicit. Include the complete asset references in project checks and target builds.
- Prove the spatial path in the new 3D example Frostline and the planar path in a standalone renderer fixture.

## Capabilities

### New Capabilities

All proposed behavior belongs to existing capabilities.

### Modified Capabilities

- `module-content-assets` owns the editable effect source, references and validation.
- `system-tween-motion` owns composition time, reproducible sampling and instance lifetime.
- `system-rendering-shaders` owns planar placement, particle admission and cost reporting.
- `system-3d-rendering` owns spatial layer appearance and per-view visibility.
- `module-editor-launcher` owns composition editing, playback and diagnostics.
- `module-build-packaging` owns target selection, dependency closure and publication.

## Impact

`@takten/animation` binds its timeline to `@takten/particles` and optional `@takten/graphics3d` output. The existing asset, command, session, build and rendering packages retain their respective responsibilities. The plan uses the installed rendering stack and adds no third-party dependency.

Frostline replaces manual lethal debris with an elimination shock wave and uses a second composition for pickups. The game owns combat, camera, sound and scoring. Cross-engine conversion, a programmable node editor, a second simulation runtime and GPU compute are outside this change.
