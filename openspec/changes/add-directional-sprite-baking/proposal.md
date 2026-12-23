# Proposal

## Why

An artist can inspect a posed model yet still see a sliding foot, a jumping pivot or a missing attachment in the shipped 2D animation. The short preview strip lacks a common frame across directions and a way to trace a displayed pixel back to the source pose.

## What Changes

- Bake a selected voxel or imported model action, or a placed actor with reviewed attachments, into directional frames and ordinary sprite clips. Keep a fixed ground origin, scale and time mapping across the set.
- Review the game-size sprite alongside its source at the same direction and phase in Animate. Identify individual contact intervals, inspect a suspect frame, edit the source and repeat the comparison at the same location.
- Distinguish steady sliding, local pose outliers, packing offsets and timing between sprite changes. Report the evidence available at each stage and withhold suggestions when contacts or motion are ambiguous.
- Offer bounded preview and guarded batch export in the editor, CLI and MCP. Verify the packed result against recorded movement and report page sizes and memory cost.

## Capabilities

### Modified Capabilities

- `module-content-assets` — Reproducible directional frame sets, clip timing, anchors and complete publication.
- `module-editor-launcher` — Integrated frame inspection, contact annotation and return to source editing.
- `module-cli-mcp` — Matched preview and export, contact evidence, bounded results and cancellation.
- `module-playtest-replay` — Read-only comparison of intended samples and displayed sprites during replay.

## Impact

Media tools own the bake and consume the existing model, motion and scene contracts. The animation workspace, shared tool requests and replay inspection expose the results. Games consume existing textures, clips and atlas pages. Existing strip requests, simulation state and default sprite playback keep their contracts. The first adoption targets the spatial fixtures and Eggsplode's chest artwork and movement traces. The proposal uses current dependencies.
