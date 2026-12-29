# Design

## Context

The existing 3D particle binding takes read-only rows and manages timeline changes. The building query supplies physical slabs, their highest point and a separate view cut. A support query resolves terrain, stairs, decks and open water. A typical close view previously considered 1,344 rain seeds or 864 snow seeds each frame, including many outside the frustum. The game advances weather fronts even while skipping travel or sleep.

## Goals / Non-Goals

Use the same world sample on ES2022 game targets, WebGL2, WebGPU, native and headless hosts. Keep visual work proportional to the local view and independent of simulation. The existing material and shore work owns shading and waves. Climate generation, movement, authored material parameters and art stay with the game. This change excludes hydraulic erosion, volumetric fluid simulation and deformation of the collision terrain by snow.

## Decisions

- **Fixed-step history.** Keep accumulated moisture and settled snow in restorable game data. Integrate constant rates up to each front, accounting for the instant the snow reserve runs dry. Evaluate fractional display time from that same state. Use deterministic math and a shared wind sample in metres per second. A frame clock alone loses the time spent travelling and cannot recover a saved storm.
- **Two queries for two meanings.** The highest physical support and roof establish landing height and shelter. The camera section clips a visible streak or flake, including its projected extent. Sky illumination through a window does not measure shelter. Build exposed drainage points from transformed slab edges, reject covered seams, and invalidate geometry by the supplied revision identity on edits and restores.
- **Surface response.** Evaluate relief in world metres using adjacent support heights. Drain open edges and steep faces, apply material absorption before pooling, and weight settled snow by the world normal. Provide the same falloff and shelter data to material sampling and contact effects. Limit footprints to actual foot contacts on snow, leave the support when it disappears and release presentation history on seeks. Water receives localized impact age and strength through its existing ripple input.
- **Presentation ownership.** Use the public spatial particle rows, existing flipbook, depth and timeline lifecycle. Seed local marks once and evaluate their phase analytically so restoring or skipping time costs one sample. An integrated particle program would replay historical fields on seek. A second particle renderer would duplicate view ordering and introduce backend-specific dependencies. Spatial decals project footprints onto the actual support without adding coplanar geometry.

## Risks / Trade-offs

- Narrow eaves, a hole or a second support at one XZ can alias a coarse material map. Use exact geometry for particle and foot contacts, sample the map at a bounded world spacing and test both sides of each edge.
- A stale map can survive two histories with the same numeric structure version. Bind derived data to the current geometry source and presentation timeline and test replacing a saved structure at equal revision.
- Dense rain can amplify support-query work. Cull before expensive sampling, keep persistent contacts bounded and measure cold and warm samples against the existing scene.

## Migration Plan

Publish the weather sample and response through `@takten/graphics3d`. Move the consuming scene from its duplicated roof, terrain and water tables to the shared queries, bind the existing art, and exercise the actual movement, save and render paths. The game already keys saves by world layout. Retain old profiles under their original layout. Verify the new layout with a fresh local profile and replay after restore.
