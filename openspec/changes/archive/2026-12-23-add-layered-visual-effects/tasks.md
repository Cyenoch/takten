# Tasks

## 1. Composition source and delivery

- [x] 1.1 Add the effect data kind, stable identities, finite intervals, placement and typed source bindings to animation authoring. Round-trip the landing example, reorder its layers and verify reference rename and undo through project commands.
- [x] 1.2 Resolve file and registered sources from one project snapshot. Test located failures for a duplicate ID, conflicting recipe, missing texture, wrong space, missing material slot, cyclic child and excessive expansion before allocating output.
- [x] 1.3 Integrate asset loading, replacement, code references and subpackage discovery. Wait on just the composition handle in a rendering app. Delay a named recipe's texture, then exercise success and failure. Verify readiness follows that texture and partial plays never appear. Exercise a failed replacement racing an older load, a saved versus unsaved snapshot, preload gating and a target missing the selected renderer. Verify the last complete generation survives.
- [x] 1.4 Document the source, units, applicable limits, registration and load contract in the owning packages. Run the documented example through project check and a headless build without device acquisition.

## 2. Planar gameplay path

- [x] 2.1 Bind the composition player to the unified timeline and existing particle playback. From the public play entry, check time zero, late frames, real and scaled clocks, editor step, recording jump and repeated cancellation with two concurrent plays.
- [x] 2.2 Implement the seeded ring placement and independent slot streams. Run 100 seeds on the 130 by 75 ellipse, assert twelve occupied sectors at full admission, verify jitter bounds and check the surviving layer after reorder and isolation.
- [x] 2.3 Integrate simultaneous admission and reporting with existing bursts and emitters. Force six available slots and then zero, check full-turn coverage, existing live particles, priorities and simulation hash parity. Pin the same-image fixture to high quality and require both 2,000 live particles throughout measurement and a median of at most two draws on WebGL2 and WebGPU.
- [x] 2.4 Reconstruct controlled particles and trails at fixed sample times. Compare direct play at 30, 60 and 120 display frames per second with a backward seek and a long frame. Include a death child, static collision, different seeds, a corrected step and two same-key occurrences. Verify cleanup and silent preview.
- [x] 2.5 Document and exercise the planar play and cancellation contract. Exercise the planar landing fixture with named recipes, dust and shards, preload, real and scaled clocks, overlap, cancellation and teardown.

## 3. Spatial output

- [x] 3.1 Bind the spatial entry to presentation transforms, rigid models, textured planes and billboards. Compare two opposite cameras and reversed view order against individually rendered references, including an opaque occluder, a held portrait and blended overlaps.
- [x] 3.2 Animate material channels and manage quality limits and owned resources. Capture two concurrent plays sharing one source, verify independent reveal and opacity, profile material creation, trigger device recovery and confirm resource retirement after the final play.
- [x] 3.3 In the new 3D game Frostline, replace manual lethal debris with authored elimination and pickup effects. Document it and capture contact, opening, widest silhouette, afterglow and expiry at a fixed seed. Verify combat, HUD, fog, restart, replay and camera visibility.

## 4. Authoring workflow

- [x] 4.1 Extend the existing particle workspace and shared timeline. Create, duplicate, retime, key, undo and reopen layers. Check source navigation, a concurrent edit, Escape, lost pointer capture and one history entry per committed gesture.
- [x] 4.2 Connect locked seed, frame navigation, mute, solo, orbit, quality and cost inspection to the game sampler. Compare with the same game frame. Supersede a long seek, close the project and verify silence, current revision, displayed time and resource release.
- [x] 4.3 Document the workflow and verify it in desktop and browser editors. Inspect 1:1 captures in English and Simplified Chinese, check narrow layouts, keyboard focus and stable geometry during loading and failures, and obtain independent visual review.

## 5. Integrated acceptance

- [x] 5.1 Build planar and spatial fixtures twice for web, WeChat and Douyin. Check output identity, bytes by package, release graphs, omitted spatial modules in planar builds, host startup, suspend and restore. Exercise native planar output and browser WebGPU separately.
- [x] 5.2 Compare the landing and elimination burst with playback disabled, one play and overlapping plays under the same scene, seed, resolution and tier. Record frame p50/p95/p99, CPU update time, measured draws, triangles, projected coverage, drops, memory and post-cleanup residency. Check existing package and render budgets and report host, device and unverified combinations.
- [x] 5.3 Run `bun run check`, the affected game, tooling and renderer suites, and `openspec validate --all --strict --no-interactive`. Verify gameplay hashes and recorded event parity across enabled, disabled and headless runs and resolve independent review findings.

## Workflow follow-up

- Archive the change after implementation and review. Validate the resulting specifications.
