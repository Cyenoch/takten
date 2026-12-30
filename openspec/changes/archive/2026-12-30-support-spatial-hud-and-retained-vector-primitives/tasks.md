# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for tasks 4.1, 4.2, 4.3. The notes below preserve the original test results and any measurements still outstanding at closure.

P0 #11 · G1–G2 · REQ-031, REQ-032, PERF-009. BUG-008 and PAIN-008 cover text composition and diagnostics. PAIN-009 and PERF-010 track the subscription work in #24.

## 1. Place and retain feedback

- [x] 1.1 Extend Follow and Offscreen props and the displayed point resolver. Verify literal, entity and socket placement under split views, parent transforms, zoom and UI scale to one UI pixel, including missing and recycled anchors. (“Orbit an actor under a scaled panel”) — Spatial HUD tests cover transformed origins, split views, socket offsets and recycled entities. The project bundle exercises planar entity getters.
- [x] 1.2 Implement indicator clearance and direction reporting. Check all clipped categories, a host capsule, safe rectangles, marker extents, clockwise angle and distance in metres under rotation. (“Aim past the host menu”) — Spatial HUD and Frostline tests check rotated marker corners, capsule clearance, direction changes through zero, distance and visibility.
- [x] 1.3 Extend the pooled feedback API and document occurrences. Exercise eight simultaneous hits, duplicates, untargeted events, merge windows, two seats, priority retirement, slot reuse and rewind. Check totals and captured coordinates. (“Eight targets in one step”, “Rewind across slot reuse”) — Spatial HUD tests cover eight targets, view identity, deduplication, retirement, unequal display intervals, frozen targets, direct restores and onceEvent replay.

- [x] 1.4 Expose paint-only visibility control, migrate the retained HUD and check pixels under static clipped ancestors. WebKit WebGL2, WebKit WebGPU and Chrome WebGL2 passed all 15 checks, covering 1× and 2× pixels and visibility during shared transitions. Direct dirty-flag writes had left the hidden pixel red at both scales.

- [x] 1.5 Place rising spatial values with a layer offset and account for pop, outline and growth. Check rapid successive hits, camera projection, planar controls and Suncrest combat frames. The gameplay test covers a headshot followed by three shield hits and a change of target and life.
- [x] 1.6 Check reserved screen regions through camera turns and zoom, including a second target entering the reticle. Verify partial correction of merged values. Matched WebGL2 and WebGPU captures each covered 46 frames with and without values. The reticle and both heads stayed clear. UI regressions cover corrections over several frames, including a new heal during replay.

## 2. Compile and render vectors

- [x] 2.1 Compile literal paths and fitted stroke icons. Test every declared absolute and relative command, non-square view boxes, holes, winding, 0.125-unit chord error and located budget failures through public tooling and headless inspection. (“Compile a curved icon and hole”, “Reject path data”) — Vector and build tests cover all SVG commands, crossing contours, holes, outer bevels, fitted strokes and pre-expansion budgets. A Web bundle executes numeric paths and icons.
- [x] 2.2 Add retained arc, sector, dash and polyline output. Compare zero and full sweeps, moving dash phase, high-density edges and draw order across buffer splits on both graphics backends. (“Draw an empty and a complete ring”) — WebKit WebGL2 and WebGPU pixel tests at 1× and 2× verify sweep coverage, moving dashes and the final color after 1,025 overlapping rings. Pipe tests inspect both submitted chunks.
- [x] 2.3 Bind paint updates and geometry invalidation. Compare pixels and inspected triangles under nested rounded clips, verify zero warmed rebuilds and stable vertices for 600 updates and zero post-unmount notifications. (“Run a cooldown for 600 frames”, “Inspect a changed shape”) — The ui-hud pixel suite checks the clipped corner and center against inspected geometry. Vector tests exercise 600 paint updates, density changes, rotated and rounded clips, exit retention and post-disposal reads.

- [x] 2.4 Limit filled-path intersection tests to overlapping edge ranges and scan only active edges. CPU tests cover shared vertices at the segment limit, crossing contours, holes, both winding rules, chunk splits and located budget failures.

## 3. Preserve text metrics and opacity

- [x] 3.1 Implement metric-dependent invalidation. Inspect 100 fixed counters and confirm unrelated layout stays idle while fallback, auto sizing, baseline and ellipsis changes propagate correctly. (“Count down and switch fonts”) — The 100-counter fixture exercises controlled fallback metrics, automatic sizing, baseline and ellipsis. Device font fallback remains unverified.
- [x] 3.2 Compose isolated glyphs with shadows before group opacity. Compare 0.5 opacity on black, white and transparent backgrounds within 2/255 with zero additional targets. Check real group bytes, reasons and explicit cascade for complex overlaps. (“Half-opacity label”, “Overlapping glyphs and blur”) — WebKit WebGL2 and WebGPU compare premultiplied channels on all three backgrounds with a 2/255 tolerance. Only the three reference groups borrow targets. Pipe tests verify cascade, overlapping bitmap glyphs, blur and offscreen exclusion.

## 4. Adopt and qualify

- [x] 4.1 Migrate Frostline hit events, synthetic view placement and radar geometry. Refresh TSX declarations, icon examples, generated docs and editor inspection. Verify planar labels and counters in Lampwright and Eggsplode. — Frostline and the editor are migrated. The named game examples are absent from this checkout. Planar regressions run through the Web build and UI tests. Cross-game and live editor verification remain pending.
- [x] 4.2 Measure five warmed 600-frame Frostline runs on the same trace, reporting mean UI update against 0.18 ms, rebuilds, uploads and visible-signal warnings. Verify zero steady topology rebuilds and zero recurring warnings. — Five headless runs averaged 0.1055 ms/frame (0.1565, 0.0875, 0.1003, 0.0923, 0.0910). Totals were 200 layouts, 645 text measures, zero vector rebuilds, zero CPU geometry bytes and zero recurring warnings. GPU transfer measurement remains pending.
- [x] 4.3 Build Web, WeChat and Douyin. Inspect full-resolution quadrants and programmatically check clipping, indicator bounds and capsule overlap under rotation and restore. Compare hashes with HUD disabled. Run `bun run check`, `bun run test` and strict OpenSpec validation. — Frostline check passed for all three targets with 4,193,329 B in the WeChat main package and 4,193,102 B in the Douyin main package. Targeted tests cover clipping, capsule clearance, rotation, restore and HUD hash parity. Full-suite and full-resolution device quadrant checks remain pending.
