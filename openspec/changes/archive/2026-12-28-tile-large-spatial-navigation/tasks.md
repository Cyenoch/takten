# Tasks

## 1. Bake bounded neighbourhoods

- [x] 1.1 Reproduce the original geometry and raster limits, then exercise the build entry point on dense heightfields and multi-tile ramps.
- [x] 1.2 Bake and join neighbouring tiles with deterministic input order. Verify repeatable bytes, distant projection, open passages, gaps and excessive raster diagnostics.
- [x] 1.3 Document the supported profile and limits against observed bake behaviour.
- [x] 1.4 Verify explicit playable bounds on padded collision, partial last tiles and invalid rectangles.
- [x] 1.5 Verify full-resolution transformed terrain beyond the expanded source budget, compact input rejection and joint local density limits.
- [x] 1.6 Verify that the flat foot of an oblique slope projects at interaction height, then repeat the road and settlement checks.
- [x] 1.7 Reproduce a lost foot at an interior change of grade. Compare native sample spacing and bounded local refinement, then verify the baked result on a diagonal ramp, cross-map walks, stacked floors, repeat builds and existing roads.
- [x] 1.8 Verify local projection on three overlapping levels where the watershed partition joins two floors.
- [x] 1.9 Verify layer-specific ledge limits, retained tops, ordinary stairs, tile continuity, validation and map cache reuse after edits to the rule or collider membership. Measure full-map costs and walk shelves with the character controller.
- [x] 1.10 Verify the solved foot along a landing after the sampled triangulation changes. Check the additional work against full-map time, bytes, reproducibility and floor selection.
- [x] 1.11 Reproduce a capsule clipping the shoulder of an angled raised obstacle. Preserve its local clearance, test a reachable top, ordinary doors, stair runs and cross-tile paths, and verify the cost on the delivered map.
- [x] 1.12 Check a diagonal grade break along the outline, including a shifted and mirrored slope. Compare the native sampling settings on ramp and full-map fixtures.
- [x] 1.13 Exercise low approaches beneath a roof and on another marked ledge. Verify passage under a raised deck, retained upper platforms and full-map cost.
- [x] 1.14 Verify local height queries at overlapping levels in a repeatable building fixture that fails when the sampler mixes floors.

## 2. Load and inspect the map

- [x] 2.1 Save ordered tile inputs and reconstruct the graph. Verify stable identities, polygon costs, directed crossings and generated document round trips on the desktop build host.
- [x] 2.2 Use whole-map bounds and reuse the active surface for pages. Verify offset, floor filtering, live state and query isolation.
- [x] 2.3 Measure long route and checkpoint work and exercise continuation, explicit capacity and rollback tests. Document budget selection.
- [x] 2.4 Verify projection precision on an inclined surface and at exact boundaries. Walk long routes through ambiguous polygon corners with immediate and bounded acceleration.
- [x] 2.5 Exercise walkable start and goal coordinates near sloped edges in short, sliced and continued routes.
- [x] 2.6 Verify a turn at a partial tile portal alongside an angled obstacle with retries disabled.
- [x] 2.7 Exercise an arrival on a projected boundary with zero retries and retain the visibility check between different polygons.
- [x] 2.8 Exercise external displacement near walkable portals and exposed corners. Verify bounded recovery, preserved action and floor boundaries, and a replay through an actual character controller.
- [x] 2.9 Verify the first steering output just short of a corner, a solid wall, and a replay of a stair landing with external motion.
- [x] 2.10 Exercise a displaced foot beside a slanted tile boundary, check wall clearance, and repeat the cross-map path with bounded acceleration.
- [x] 2.11 Verify lossless contour and detail elevations on a dense valley, compare all tile inputs, and measure map size and load cost.
- [x] 2.12 Verify that a complete request between disconnected floors consumes no expansions, while partial walks and directed crossings retain their route semantics.
- [x] 2.13 Exercise frontier capacity and cold restore across the 16-bit boundary. Verify oversized suffix reporting, unchanged route choice, checkpoint costs, and constrained per-step work on the large valley and existing fixtures.
- [x] 2.14 Compare normal and resumed step costs for the same long search. Verify that its record layout, heap order and checkpoint bytes are independent of the temporary index.
- [x] 2.15 Reproduce external oscillation at a waypoint, verify bounded stalls, slow progress and restore, and replay the affected characters.
- [x] 2.16 Verify short displacements across connected narrow faces, wall and floor separation, radius limits and continued walks at tile corners.
- [x] 2.17 Exercise overshoot at a visible turn and an occluded turn. Replay opposing motion near shared waypoints and verify both agents progress.
- [x] 2.18 Walk through partial and angled portals with quantized controls and retries disabled. Verify an actual wall, slow movement, bounded acceleration and a restored walk.
- [x] 2.19 Reproduce turns at the same horizontal coordinates with different sampled heights. Check motion on that step, protected actions and the motor heading during a zero-speed intent.
- [x] 2.20 Verify a quantized foot on connected faces at one vertex, with a closed seam as a negative case. Replay the same routes from fixed endpoints on both maps.
- [x] 2.21 Verify recovery from a stalled approach to a nearby portal beside an angled wall. Check speed, the wall and the retry budget.
- [x] 2.22 Recover a distant opening on the current convex face after a slide. Exercise bounded turns, quantized steps, absent motion, directed actions, the old offset cases and fixed cross-map walks.
- [x] 2.23 Verify a continuous sideways displacement on a long path edge. Confirm the body can return under its own motion and the original radius, speed, obstacle and action limits still apply. Replay the failing physical traverse and the fixed precision cases.

## 3. Integration

- [x] 3.1 Measure repeated two-kilometre settlement bakes, initial load, local queries and cross-map paths alongside the existing scene.
- [x] 3.2 Run navigation and build regressions, affected type and style checks and strict OpenSpec validation. Record any gaps.

- [x] 3.3 Bake the extended settlement map and compare all polygon attributes, contour vertices, detail triangles and directed links with the original uncompressed inputs. Check routes across the resulting graph.

## Workflow follow-up

- Obtain independent review and archive the validated change with the project integration.
