# Proposal

## Why

A shield should ripple where a hit lands, follow its owner and take another hit while the first wave fades. Today an artist can time bursts and rigid props, but a programmer has to connect gameplay, materials, motion and rendering by hand for each such effect.

## What Changes

- Let authors build reusable effects from ordered modules, typed parameters, external data, event streams, material graphs and several renderers driven by one simulation. Keep the short recipe path for a simple spark.
- Support attached and sustained effects, independent hits, animated sockets and surfaces, three-dimensional forces and collisions, lit particles, ribbons, beams and mesh instances.
- Share scene color and depth safely across effects. Add local refraction, soft intersections, procedural highlights and per-instance material control to the planar and spatial pipelines.
- Extend the particle workspace, CLI and MCP with graph editing, interactive input, repeatable inspection, cost attribution and guarded export.
- Run portable effects on WebGL2. Let authors schedule bounded particle and grid passes. Offer browser WebGPU compute, sorting, culling, fluid grids and volume rendering with explicit portable alternatives. Bake expensive layers into reviewed sprite sequences.
- Ship a new, standalone 3D encounter in `examples/vfx`. Players strike a guardian's glass shield, dodge a fire vortex, swing a blade, chain lightning through pylons, pull debris into a gravity well and shatter the guardian. Make all six actions independently repeatable in the same playable scene.
- **BREAKING** Migrate composition sources to a single updated version and update all writers, fixtures and consumers together. Preserve existing finite playback, particle recipes and gameplay replay behavior.

## Capabilities

### New Capabilities

- `system-particle-programs` — Ordered behavior, typed particle data, event routing, spatial motion, compute and field simulation.

### Modified Capabilities

- `module-content-assets` — Source ownership, composable graphs, validation, migration and effect baking.
- `system-tween-motion` — Live instances, binding, clocks, input history, seeking and retirement.
- `system-rendering-shaders` — Programmable materials, planar output, shared view inputs, batching and costs.
- `system-3d-rendering` — Posed emission surfaces, spatial renderers, visibility, depth, volumes and the playable 3D example.
- `module-editor-launcher` — Module and graph authoring, interaction, particle inspection and cost review.
- `module-cli-mcp` — Discoverable edits, reproducible samples, diagnostics and guarded export.
- `module-build-packaging` — Target selection, device checks, dependency closure and recovery.

## Impact

Extend the existing particle, animation, rendering, asset and tool owners. Keep the runtime independent of editor libraries and the deterministic World independent of visual quality. Evaluate a controlled graph canvas for the editor. Qualify the spatial and compute paths against the current renderer before adding a runtime dependency. The new example is the acceptance project from the first shield hit through final release builds. Each delivery includes captured evidence and an explicit cost comparison.
