# Design

## Context

The [media bake entry](../../../../packages/tools/media/src/models/bake.ts) already exports both solvers. A directional field uses world-space triangles. A probe volume samples surfaces and emitters in the volume's frame. The [runtime lighting contract](../../../../packages/features/graphics3d/README.md#indirect-diffuse-lighting) binds a shadow asset by path and a probe by name.

## Goals / Non-Goals

Expose one offline operation on the selected light or volume in the desktop and browser editors. The author selects fixed contributors and the output location. Reuse the existing light transport, storage formats and runtime loading policy. Automatic classification of moving objects and background rebakes are outside this change.

## Decisions

1. Resolve selected occurrences from the accepted project snapshot, including active prefab overrides. Use their exact source model scenes and effective transforms. Camera culling, Solo and display LOD cannot define bake membership. Show the inputs before starting work. Name the offending occurrence and slot if the current baker cannot express a requested surface.
2. Run [lightProbeSurfaces](../../../../packages/tools/media/src/models/probeSurfaces.ts) in the tools host, including instance transforms and effective material choices. For [directional shadows](../../../../packages/tools/media/src/models/directionalShadow.ts), use fixed opaque casters in world space and the direction **toward** the light. For probes, transform surfaces and stationary emitters into the volume frame, using emitter directions **into** the scene. Take size and resolution from the bake request. [cachedLightProbeVolume](../../../../packages/tools/media/src/models/probeCache.ts) already separates surface capture from light integration.
3. Keep the candidate local to the editing session. Use the existing viewport texture path for shadows and the [probe source lifecycle](../../../../packages/features/graphics3d/src/probes.ts) for a temporary probe binding. Restore the current accepted view on dismissal. Scope long work to the request and discard stale completions. Use the same source revision and external file checks as other media reviews at acceptance.
4. Stage the bytes at a fresh project asset path. The [asset command](../../../../packages/commands/src/assetFiles.ts) rejects overwrites and the [edit session](../../../../packages/commands/src/session.ts) requires a disk move to stand alone. Save through `asset.add`. Beside the saved directional field, offer the usual inspector action to assign its `.layers.png` to the light. The binding has its own undo step. For probes, show the saved path and volume source name for the project's normal registration.

## Risks / Trade-offs

An expensive capture can finish after a new scene opens. Test this with a delayed result and check that no stale field is installed. Verify the accepted output in a game using the existing probe registration or directional binding. Solvers and tools stay out of game bundles and fixed-step state.
