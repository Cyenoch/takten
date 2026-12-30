# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for tasks 4.2, 4.3. The notes below preserve the original test results and any measurements still outstanding at closure.

P0 #06 · B3–B4 · REQ-001, REQ-002, REQ-003, PERF-004, PERF-005. Shared ownership covers PAIN-006 for material binding and BUG-003 and PERF-007 for retained actors.

## 1. Resolve one material

- [x] 1.1 Extend the component registry and migration for surface transforms and sparse overrides. Verify per-bit multiplication and replacement, empty and named slots, missing-slot errors and isolation of two textured instances. (“Repeated model under moving lights”, “Highlight one textured actor”)
- [x] 1.2 Compile lit entries and document their channels. Check reflected map, normal and material channels and indirect attachment reads. (“Light a procedural surface”, “Environment and view exposure”)
- [x] 1.3 Bind component handles and typed writers for meshes and billboards. Exercise invalid self-reads, constrained profiles, time and map updates and stale writes after replacement. (“Read the writing attachment”, “Rebind a shield”)

## 2. Project and cut

- [x] 2.1 Implement receiver filtering, depth reconstruction and declared decal alternatives. Exercise ten overlapping projectors with a 130 metre far plane, layer selection, required normals, fallback and expiry. (“Footprints across an outpost”, “Missing receiver support”)
- [x] 2.2 Apply per-view focus coverage to depth, main color, shadows and displayed picking. Check four headings, seat and destination isolation, unmarked walls, keep and match depth materials and light layer isolation. (“Look through different parts of one roof”, “Shadow budget and layer isolation”)
- [x] 2.3 Wire focus loss, fade timing and capability checks. Check paused coverage inputs, explicit stencil fallback, recovery and preparation without a background reader. (“Remove the focus”, “Require stencil”)
- [x] 2.4 Submit disjoint focus masks together and verify independent pixels, picks, fades, focus loss, recycling, recovery and conflict reporting. (“Independent openings in one view”, “Ambiguous group assignment”)

## 3. Blend and batch

- [x] 3.1 Apply the six equations to surfaces, billboards, particles and VFX. Check blend factors, destination-copy selection, depth state and unsupported mode rejection. (“Compare both source encodings”, “Unsupported translucent target equation”)
- [x] 3.2 Sort each transparent view and merge compatible spans. Check the order and fades of 98 objects from opposite sides, batch reasons, full IDs and retained capacity across 63 and 65 instances. (“Interleave glass and sparks”)

## 4. Migrate and qualify

- [x] 4.1 Migrate Frostline terrain, footprints and roof tags and the VFX shield, lens, preview and pixel fixtures. Retire the aperture pass and imperative material API. Regenerate docs, typecheck game and editor paths and run the targeted headless tests.
- [x] 4.2 Run 32-unit seed 42 traces at 720p for five warmed rounds, collecting 600 rendered frames each. Require average draws at or below 90 in battle and 95 during cutaway with equivalent objects and hits. Verify 100 visibility cycles without hidden reclones.
- [x] 4.3 Compare full-resolution captures and simulation hashes through loss and restore on Web, WeChat and Douyin WebGL2 and opt-in browser WebGPU. Run `bun run check`, `bun run test` and strict OpenSpec validation.

### Qualification evidence

The targeted Bun run covered 91 files with 703 passes, one skipped native packaging test and zero failures. The 32-actor test preserved private skeletons through 100 visibility changes. The 720p draw-count and hit traces remain outstanding. The full repository test suite belongs to the milestone gate.

Device checks retained under 4.3 cover these acceptance criteria.

- 1.2–1.3 — Compare rotated atlas repeats with standalone textures at mip boundaries, emission-off shadows, two camera exposures under moving lights and one frozen background shared by visible readers in `spatial-lenses`.
- 2.1–2.3 — Compare ordered prints across 130 metres of sloped receivers, masked wall backs, sky, bias and normal contributions. Check two seats and held portrait picks in `spatial-pick-cutaway`, keep and match shadow silhouettes, paused dither pixels, recovery and zero added camera passes or captures on a clear view.
- 3.1–3.2 — Run `spatial-blends` for both source encodings over opaque and translucent destinations. Compare 98 interleaved objects against individual draws and contributing picks from opposing cameras, including masked and additive barriers.
- 4.1 — Exercise the rendered Frostline game, editor preview and material inspection paths on a live backend.
