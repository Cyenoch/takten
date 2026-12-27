# Tasks

## 1. Define the fixed shape

- [x] 1.1 Extend the geometry catalog, collider and authoring hints. Verify immutable float32 identity, malformed parts and invalid body placement with feature tests, and update the component and physics guides.

## 2. Use the same geometry in play and tools

- [x] 2.1 Build native compound shapes. Verify posed queries, filtering, contacts, sensor changes, movement and restorable edits in the deterministic backend tests.
- [x] 2.2 Generate local compound surfaces for build and editor tools. Verify composed placement, gap preservation, catalog dimensions and retention across recipe edits with tool tests.
- [x] 2.3 Populate fixed indexes from Rapier's committed shapes. Verify restore, disposal, dynamic edits and equivalent authority with zero, one and 32 active predictors.
- [x] 2.4 Reproduce heightfield grid holes and compound endpoint misses with the installed solver. Verify all ray entry points, transformed and asymmetric edges, range ties, ground contact and restore. Compare 500 and 512 cell fields at four metre pitch.
- [x] 2.5 Check controller reuse across unrelated edits, capsule and mask changes, and restore against reference worlds and sustained dynamic replacements.
- [x] 2.6 Reproduce near-line misses on the 512-cell scene and isolated native fields. Verify the nearest crossing, normals, filters, range and restore in both directions, including corner contacts, non-square and non-power-of-two grids. Measure first and repeated query costs and sample reuse across restores.
- [x] 2.7 Isolate small-sphere and motor support misses with the installed bindings, including local single-cell alternatives. Verify finite face, edge and vertex sweeps, initial overlaps, motion margins, filters, buffer reuse and replay with real geometry.
- [x] 2.8 Confirm a solved landing on individual and grouped boxes. Verify rotation, adjacent clear space, walls, slopes, jumping, prediction and restoration with the existing motor profile.
- [x] 2.9 Reproduce false downward snaps during level travel. Verify foot clearance on individual and grouped boxes, upward deflections, real steps, diagonal motion under low ceilings, prediction, authority and rollback.
- [x] 2.10 Verify sustained diagonal travel at different starting positions, after a height change and near a ceiling. Recheck walls, steps, moving bodies, slope travel, replay, memory and predictor parity.
- [x] 2.11 Verify varying wall-slide speeds with a warmed public sweep and 32 motors sharing one index. Count native shape allocations and releases. Cover grazing contact removal, retained blockers, motion filters, narrow openings, thin walls and replay.
- [x] 2.12 Reproduce downhill support loss on a wide box, validate finite face contact against the native binding and check sustained movement, ledges, sibling obstacles, jumps, terrain, authority, prediction, replay and warm allocations.

## 3. Verify the complete workload

- [x] 3.1 Compare full image bytes, motion, capture and restore for grouped and individual solids with 32 characters, a 500 by 500 cell terrain, buildings, cover and up to 10,000 trunks. Check replay hashes and native disposal and document the measurements.
- [x] 3.2 Run the affected suites, type and style checks, generated component documentation check and strict OpenSpec validation.
- [x] 3.3 Compare solver images and motor state with zero, one and 32 predictors. Check the revised terrain queries and full rollback paths on both supported host runtimes and verify the Web build.

## Workflow follow-up

- Archive after independent review of the integrated change.
