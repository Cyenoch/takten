# Tasks

## 1. Source geometry

- [x] 1.1 Define the collision recipe, selector, limits and located errors in the content pipeline. Load a saved and unsaved source and verify duplicate names, ambiguous nodes and missing files identify the exact input.
- [x] 1.2 Use the validated GLB document to expand rigid occurrences and explicit proxies. Compare transformed vertices, winding and probe hits for mirrored ancestry, repeated instances and non-indexed triangles. Exercise deformed and singular input.
- [x] 1.3 Bake evaluated voxel occupancy with the original pivot and cell size. Verify recoloring preserves identity, filling a doorway changes its sweep and visual simplification cannot affect contacts.
- [x] 1.4 Document and run an import example for a rigid scene and a separate moving proxy. Confirm a fixed-only surface on a moving body is rejected before publication.

## 2. Planar masks and bounded proxies

- [x] 2.1 Trace a selected source frame through trim, threshold and pivot conversion to ordinary convex pieces. Assert the nine-cell ring fixture, a nested island and identical results after atlas repacking.
- [x] 2.2 Run the existing backend hull and decomposition operations in an isolated tool scope. Verify child frames, deterministic ordering, cancellation and release during a concurrent playtest.
- [x] 2.3 Check decoded work, physical precision and actual output budgets. Exercise empty masks, collapsed triangles, coplanar hulls and a candidate with seven parts against a limit of four. Inspect the measured values and retained prior output.
- [x] 2.4 Document proxy choice and planar units in the content guide. Recreate the open arch and U-shaped movable prop and confirm each side has its own hit identity.

## 3. Revision and placement

- [x] 3.1 Generate manual and baked 3D names before authoring resolution. Compare clean and warm authoring, game and verifier fingerprints, and reject the previous checkpoint after a same-name physical edit.
- [x] 3.2 Create a revision-bound placement diff with one undo and redo. Refresh two prefab instances and verify stable children, friction overrides, unrelated edits, conflict diagnostics and an empty repeated acceptance.
- [x] 3.3 Verify accepted 2D physical identity during build. Check that a changed mask blocks a stale placement and the updated shapes agree across Box2D, Rapier and a headless build.
- [x] 3.4 Provide resolved fixed occurrences to the build pipeline. Verify a translated prefab applies its body pose once and a superseded bake cannot overwrite a newer publication.

## 4. Author review and delivery

- [x] 4.1 Show candidate geometry, original geometry, per-part costs and located errors in the corresponding 2D and 3D viewports. Inspect at full resolution and confirm cancellation or selection changes release preview resources and preserve play state.
- [x] 4.2 Expose the same dry run, acceptance and bounded inspection through project commands, CLI and MCP. Verify saved versus attached revisions and reject stale continuation and acceptance. Regenerate and check command documentation.
- [x] 4.3 Bake and cross the harbor ramp through the normal Sunshift build. Compare headless and displayed replay contacts and verify the original delivery still finishes.
- [x] 4.4 Inspect Web, desktop, WeChat and Douyin artifacts for tool and physics isolation. Record bundle deltas for a planar project and a project with physics omitted, then run `bun run check` and strict OpenSpec validation.
