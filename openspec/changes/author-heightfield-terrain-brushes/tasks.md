## 1. Terrain and commands

- [ ] 1.1 Share triangle height queries, support optional tint and immutable field replacement.
- [ ] 1.2 Implement validated terrain data and a deterministic stroke command with undo and redo.
- [ ] 1.3 Refresh terrain resources on both backends and test unchanged and replaced data.

## 2. Editor

- [ ] 2.1 Add 3D brush controls, picking, preview, cancel and history integration.
- [ ] 2.2 Check an opted-in project through a saved edit, reopening and gameplay sampling.
- [x] 2.3 Add scoped project offsets to the 3D edit viewport and sample displayed branches for rendering, picking and transform handles.
- [x] 2.4 Verify terrain preview, drag, cancellation, history and document replacement preserve authored coordinates and isolate Play.

## 3. Verification

- [ ] 3.1 Check docs, behavior tests and strict spec validation.
- [ ] 3.2 Review the full change independently and resolve findings.

## 4. World-space terrain sampling

- [x] 4.1 Share the full-resolution vertical query for transformed sheets and check tilted, sheared, multiple-hit and perimeter cases.

## 5. Terrain simulation compatibility

- [x] 5.1 Compose authored presentation poses through display and game parents for both gameplay queries and content identity.
- [x] 5.2 Hash declared terrain grids, sources and placements consistently across the CLI and captured Play revisions.
- [x] 5.3 Keep active simulation inputs stable across edits, allow compatible visual refreshes and verify recording compatibility in an opted-in project.

## 6. Terrain rays and shared placement

- [x] 6.1 Share clipped triangle traversal between vertical sampling and deterministic pointer rays. Check transformed sheets, narrow ridges, multiple hits, boundaries and degenerate rays.
- [x] 6.2 Verify shared parent transforms against the physical support point in preview and play, including undo and redo.
- [x] 6.3 Exercise placement, construction, aiming, floor overrides, inventory and rollback through captured game input.
