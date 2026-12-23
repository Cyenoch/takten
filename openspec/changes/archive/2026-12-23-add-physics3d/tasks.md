# Tasks

## 1. Prove a game can simulate and restore one collision

- [x] 1.1 Create the feature and backend workspaces, review the pinned release and lock the deterministic 3D package exactly. Verify the release digest against the [design](design.md), game-target type checking and a clean frozen dependency install.
- [x] 1.2 Compose simulation poses and optional spatial views through the transform owner. Test both registration orders, explicit transforms, pending defaults, HMR and merged editor preview. Compare same-World children and presentation roots following a sampled pose through pause, teleport, restore, unload and same-id replacement. Check old 2D and presentation-only snapshots byte for byte.
- [x] 1.3 Register the service, settings, components, capabilities and scoped backend. Run device-free configuration, then build two Apps from the same backend selection with different limits. Cancel one startup and verify subsequent acquisition and disposal of the survivor.
- [x] 1.4 Add the first playable project entry under `examples/physics3d` with a fixed floor and a falling dynamic body. Run the ordinary render and headless entries. Check first-commit query visibility, landing, contact identity and the displayed pose.
- [x] 1.5 Prepare the resizable raw image in the shared ECS restore path before Arena replacement. Check empty, partially packed and full images, damaged ring slots and direct snapshots. Verify immediate queries in the first observer and compare at least 120 suffix steps and ordered events with an uninterrupted run.
- [x] 1.6 Document the opt-in setup, coordinate system and step contract in the package READMEs. Run the documented example from an isolated consumer of the packed packages, checking its declarations, module resolution and WASM file.
- [x] 1.7 Reproduce the velocity and push probes through the backend. Demonstrate movement on a reversing platform beside a wall, one point impulse on a crate, and rewind of a pending move. Check controller queries leave the committed image intact.
- [x] 1.8 Run the 100-body full App baseline through the network timeline. Freeze the correction and 40-step history budgets against the reference fixture in the design. Resolve misses before expanding the feature.

## 2. Deliver imported WASM on the actual target

- [x] 2.1 Extend the subpackage plugin's configuration and generated help with the target-specific `wasm` mapping. Test a module-only package, duplicate or empty assignments, reserved names, remote and code conflicts, absent keys and host-specific selections.
- [x] 2.2 Resolve placement from the used import graph before manifest insertion. Verify one local binary, correct logical and physical names, origins, compression, valid host entry and manifest root in each mini-game release. Verify unused imports and unassigned 2D modules separately.
- [x] 2.3 Apply main, local and total budgets to the same resolved package set. Exercise Douyin with and without a local package, configured warnings and hard limits, and verify a failed build preserves the prior output.
- [x] 2.4 Integrate first-use loading before the file gate. Exercise concurrent startup with a cancelled waiter, one progress item, one failed and one successful host call. Test exhaustion, user retry, re-entry, a corrupt module with one instantiation attempt and ordinary package gating.
- [x] 2.5 Bind frozen module bytes to build, replay and compatibility identity. Rebuild after changing a same-name binary and prove the previous generation never uses the new bytes. Compare uncached, cached and externalized-engine paths.
- [x] 2.6 Qualify the WeChat and Douyin physics subpackages and first collision. Record placement, compression, bytes, post-step hashes and diagnostics. The project owner accepted the [simulated host results](verification.md#mini-game-acceptance) and waived physical client measurements, including iOS instantiation and cold and warm starts, for this change.
- [x] 2.7 Exercise Web, desktop WebView, native simulation, editor, headless, server AOT and precompiled Worker loading. Check release graphs for physics-only, graphics-only, both and neither. Confirm existing renderer selection and Worker limit checks still apply.

## 3. Complete bodies, geometry and pose synchronization

- [x] 3.1 Add velocity, gravity scale, mass from density, damping, axis locks, sleep, wake, forces, torques and point impulses. Verify units and once-only consumption with one and multiple subdivisions, including rollback of pending input.
- [x] 3.2 Resolve current rigid ancestors and child collider frames through the transform package. Test an update-phase parent move, ordinary kinematic targets, explicit teleports with both velocity policies and descendant interpolation. Reject conflicting dynamic writes before solving.
- [x] 3.3 Reconcile body and collider creation, removal, reparenting and replacement in stable dependency order. Test full handle preservation, simultaneous slot reuse, scene unload, persistent entities and same-numbered entities in another World.
- [x] 3.4 Support boxes, spheres, capsules, cylinders, local offsets, compound bodies, material response, massless sensors and mutual masks. Verify friction, bounce, a high-bit filter and an invisible trigger on a compound crate.
- [x] 3.5 Validate and freeze named convex hulls, fixed indexed surfaces and heightfields. Reject invalid triangles, dimensions, sample counts and degenerate hulls. Check asymmetric height samples after restore and a moving hull on a fixed ramp. Compare physical results when simulation models change and full hashes for presentation-only changes.
- [x] 3.6 Exercise the dynamic-target CCD case from the design with detection on and off. Verify contact evidence, thin fixed geometry and repeatability across subdivisions. Document motion, collision layers, geometry encoding and measured size implications.

## 4. Deliver gameplay queries, events and mechanisms

- [x] 4.1 Expose committed ray, overlap, sweep and active-pair queries with identity and step. Test zero-step availability, initial overlap, equal distances, multiple children, sensor and self filtering, pending edits and query-only hash stability.
- [x] 4.2 Emit canonical solid and sensor transitions with oriented contact data. Test entry and exit within one step, filter changes, removed children and a sleeping pair. Compare exact event sequences across restore and correction.
- [x] 4.3 Add fixed, spherical, revolute and prismatic constraints with local frames, limits and applicable motors. Verify loaded joints across restore, drive limits, endpoint deletion and slot reuse. Document measured anchor and travel tolerances.
- [x] 4.4 Implement capsule placement, step-local velocity and additive displacement, sliding, slope limits, step and snap controls. Test spawn and teleport with subsequent zero and opposing inputs, pending-state restore, jumping into a ceiling and a compound crate pushed once across multiple subdivisions.
- [x] 4.5 Track a kinematic support point across steady travel, stop, reversal, rotation, descent, a wall, jump, transfer, removal and rewind. Verify carry is applied once and the requested, clipped and achieved displacements explain the final pose. Document query visibility, motor and character usage.

## 5. Qualify saves, rollback and long-running sessions

- [x] 5.1 Version the image and shape fingerprint in the layout. Test changed solver, capacity and geometry rejection through save, replay and network entry points. Verify an incompatible load preserves the live game and document migration and restart behavior.
- [x] 5.2 Stage complete results before publication. Check same-layout corrupt saves and recordings, native decode refusal, invalid mappings, over-capacity geometry and solver faults. Verify original gameplay after preflight rejection, fault isolation after a throwing observer, recovery from a good checkpoint and session termination on failed recovery.
- [x] 5.3 Verify loaded motors, active pairs, sleep and pending commands after direct restore, ring rollback, zero-step seek, same-tick system replacement and save load into fresh and previously used Apps. Compare queries, per-step hashes and ordered events.
- [x] 5.4 Use the existing network correction fixtures with delayed, lost and reordered inputs and a mid-run join. Exercise a state larger than one network message. Verify zero confirmed divergence, one-shot presentation and the authoritative room freeze boundary.
- [x] 5.5 After 4,000 warm-up restores, run two more batches of 4,000 with queries and interleaved Apps. Require baseline live owners and zero additional pages in the final batch. Verify disposal, failed loading and changed generations release all reachable resources once.
- [x] 5.6 Benchmark 25, 100 and 200 awake bodies through the full App. Record step, sync, serialization and eight-step correction p50/p95, actual 40-step history and peak WASM memory. Verify the frozen 100-body targets. Reject the large triangle grid at 1 MiB, measure at 4 MiB and compare its heightfield. Publish commands, budgets and results with the backend.

## 6. Author, edit and inspect physics

- [x] 6.1 Register editable fields, internal fields, layers, joint relations and presets through `./authoring`. Share one geometry catalog with game configuration. Check canonical ordering and reject same-name vertex or scale mismatches per target. Test invalid stored output, prefab overrides and two instances of the same door assembly.
- [x] 6.2 Share resolved-assembly validation across creation, scene loading, prefab refresh, editing and builds. Verify orphaned shapes, bad axes, non-rigid chains, conflicting motion tracks and invalid endpoints fail at the right occurrence without partial mutation.
- [x] 6.3 Add spatial collider and joint controls using existing editor gestures. Verify rotated parents, collider-only selection, shape resizing, undo, cancellation and lost pointer capture in the real editor. Document the interaction beside the controls' existing guide.
- [x] 6.4 Draw optional committed shapes, contacts, normals, anchors and sleep state through the existing viewport overlay. Verify paused preview, seek, camera changes, device recreation and teardown preserve picks and simulation hashes.
- [x] 6.5 Record allowed paused changes through existing edit history. Verify support removal wakes the affected body and a camera-derived impulse replays once headlessly. Test cancellation and read-only playback permissions.
- [x] 6.6 Expose shared CLI and MCP inspection for documents, live games and recordings. Verify parity with game queries, source and lifetime evidence, pagination across immutable recording reads, rejected cursors after same-step correction or session replacement, resource limits, missing measurements and existing planar outputs.
- [x] 6.7 Generate reference docs and schemas. Run `bun run docs`, `bun run docs:check` and the documented CLI and MCP examples against the new project. Compare the diagnostics for one invalid joint across tools.

## 7. Exercise the complete game

- [x] 7.1 Finish the dedicated example with a pushable crate, plate, motorized gate, moving platform, jump, terrain and fast projectile. Document controls, package choices and how to reproduce a successful run. Play the level through the normal game entry and verify each mechanism affects the outcome.
- [x] 7.2 Record the playable route and replay the same simulation layout and content with and without display at varying frame cadence. Force a pause, single step, seek, rollback and late join during contact. Compare final gameplay, all checkpoint hashes and ordered events.
- [x] 7.3 Qualify the shared recording on Bun JIT, server AOT including trimmed builds, browser engines and both mini-game targets. Run a 10,800-step deterministic stress case on JIT and AOT. Record environment, package sizes, results and remaining host limits. See [mini-game acceptance](verification.md#mini-game-acceptance) for the owner-approved scope.
- [x] 7.4 Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`. Verify existing planar and spatial games retain their baseline layouts, recordings and relevant bundle graphs, and verify packaged consumers from a clean installation.
