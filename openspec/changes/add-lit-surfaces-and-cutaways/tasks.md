# Tasks

P0 #06 · B3–B4 · REQ-001, REQ-002, REQ-003, PERF-004, PERF-005. Shared ownership covers PAIN-006 for material binding and BUG-003 and PERF-007 for retained actors.

## 1. Resolve one material

- [ ] 1.1 Extend the component registry and migration for surface transforms and sparse overrides. Verify per-bit multiplication and replacement, empty and named slots, missing-slot errors and isolation of two textured instances. (“Repeated model under moving lights”, “Highlight one textured actor”)
- [ ] 1.2 Compile lit entries and document their channels. Compare rotating atlas repeats with standalone textures, emission-off shadows and two camera exposures under changing light. (“Light a procedural surface”, “Environment and view exposure”)
- [ ] 1.3 Bind component handles and typed writers for meshes and billboards. Exercise invalid self-reads, constrained variants, one frozen background, time and map updates and stale writes after replacement. (“Read the writing attachment”, “Rebind a shield”)

## 2. Project and cut

- [ ] 2.1 Implement receiver filtering, depth reconstruction and declared decal alternatives. Check ten overlapping prints across 130 metres, back faces, sky, normal requirements, bias and expiry. (“Footprints across an outpost”, “Missing receiver support”)
- [ ] 2.2 Apply per-view focus coverage to depth, main color, shadows and picking. Test four headings, two seats, held targets, unmarked walls, keep and match policies and light layer isolation. (“Look through different parts of one roof”, “Shadow budget and layer isolation”)
- [ ] 2.3 Wire focus loss, fade timing and capability checks. Verify stable dither across paused frames, explicit stencil fallback, recovery and zero extra camera or capture on an unobstructed frame. (“Remove the focus”, “Require stencil”)

## 3. Blend and batch

- [ ] 3.1 Apply the six equations to surfaces, billboards, particles and VFX. Compare straight and premultiplied inputs on opaque and translucent targets, including a destination-copy path and unsupported mode rejection. (“Compare both source encodings”, “Unsupported translucent target equation”)
- [ ] 3.2 Sort each transparent view and merge compatible spans. Compare 98 interleaved objects with individual draws and picks from opposite sides. Verify batch reasons, full IDs and retained capacity across 63 and 65 instances. (“Interleave glass and sparks”)

## 4. Migrate and qualify

- [ ] 4.1 Migrate Frostline terrain, footprints and roof tags and the VFX shield, lens, preview and pixel fixtures. Retire the aperture pass and imperative material API. Regenerate docs and verify the normal game, editor and inspection paths.
- [ ] 4.2 Run 32-unit seed 42 traces at 720p for five warmed rounds, collecting 600 rendered frames each. Require average draws at or below 90 in battle and 95 during cutaway with equivalent objects and hits. Verify 100 visibility cycles without hidden reclones.
- [ ] 4.3 Compare full-resolution captures and simulation hashes through loss and restore on Web, WeChat and Douyin WebGL2 and opt-in browser WebGPU. Run `bun run check`, `bun run test` and strict OpenSpec validation.
