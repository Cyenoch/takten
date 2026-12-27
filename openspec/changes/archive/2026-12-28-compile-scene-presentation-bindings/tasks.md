# Tasks

## 1. Compile both domains (A1, REQ-011)

- [x] 1.1 Extend scene and prefab schemas, presets, registry validation and field provenance. Test nested defaults, variants, instance and part overrides, including a component registered in both domains and a duplicate write in one layer.
- [x] 1.2 Produce independent sorted tables, asset closures, reference indices and revisions. Compare incremental and cold compilation after extraction, renaming and override reversion. Verify art-only edits keep simulation handles and indices stable.
- [x] 1.3 Preflight branch anchors and both plans before allocation and scene exit. Test excluded anchors, cycles, cross-domain relations, dual root transforms and runtime fields. Verify located errors preserve the active scene, leases, undo history and next allocated ID.
- [x] 1.4 Extend generated prefab and layout types, command metadata and authoring docs. Type-check nested game and visual references, reject unknown domains and exercise optional and required lookups after destruction, wrong-layout selection and re-entry.
- [x] 1.5 Validate and document simulation-side `dynamicBinding` declarations before art stripping. Reject invalid sources and choices before allocation. Verify deferred prefab registration at startup, fingerprint invalidation on a declaration edit and zero layout or hash drift in projects without bindings.

## 2. Bind live sources (PAIN-001, PAIN-002)

- [x] 2.1 Wire scene entry, direct and recorded switches, context spawns and nested replacements to simulation source records. Freeze sparse layout with change 03. Verify two dynamic instances, slot reuse, inherited ownership, standalone presentation spawns and prepared-root rejection before allocation.
- [x] 2.2 Reconcile displays after flush. Test caller-owned and persistent descendants through leave, re-entry, rewind and source destruction. Verify reverse cleanup, retained leases and exactly one display per surviving source.
- [x] 2.3 Guard async completions by visit, full identity, revision and epoch. Replace a pending appearance, fail its successor, then recover. Verify error paths, late release and display at the current pose.
- [x] 2.4 Sample each anchor once before views. Compare nested nonuniform scale, shear, teleport, pause and restore with the full affine reference and verify an unrelated same-numbered visual persists.
- [x] 2.5 Compare caller-owned ordinary, prepared and explicitly bound spawns with equivalent incremental commands. Verify membership, source rows, listener order, IDs and hashes. Spawn a nested branch in rendered, art-stripped and headless builds and compare its recorded identity after restore.
- [x] 2.6 Bind the loaded start scene and propagate presentation transforms before spatial renderer preparation. Check initial world poses, first-frame identity, cancellation, idle input and unchanged simulation state through the player entry point.
- [x] 2.7 Defer uncommitted surface inputs only during automatic startup. Verify a first-frame pose input writer through the player on WebGL2 and WebGPU and retain diagnostics on explicit preparation and drawing.
- [x] 2.8 Run scene-owned presentation setup on published parts before the initial transform pass. Check lifetime and failure handling, compare direct-entry camera poses and visibility ranges with the first frame, and verify material preparation on the Web player.

## 3. Authoring and migration (PAIN-009)

- [x] 3.1 Connect editor picking and preview to authored paths. Place the collider, model and light fixture, undo, redo, save and reopen. Verify late picks, visual-only refresh and the required restart on physical edits.
- [x] 3.2 Run identical preflight, apply, revert, extraction and undo through CLI and MCP. Compare canonical bytes and failure locations.
- [x] 3.3 Add the shared allocating-read diagnostic. Check helper calls from systems and frame loops through CLI and MCP, then replace them with field reads. Verify locations and suggestions agree and a retained inspection snapshot stays valid.
- [x] 3.4 Migrate Frostline relay placements, species and rotation values. Retire matching name-based and numeric-ID assembly. Compare selection and screenshots against fresh loads and verify shared planar flows in Lampwright and affected Eggsplode callers.
- [x] 3.5 Replay 900 identical steps with and without the forest on Web, WeChat, Douyin and headless. Compare IDs, inputs, snapshots, hashes and presentation revisions. Rehearse failed migration and matched-version rollback. Regenerate docs and run `bun run check`, `bun run test` and strict OpenSpec validation.
