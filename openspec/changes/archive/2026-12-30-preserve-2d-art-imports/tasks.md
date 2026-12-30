# Tasks

## 1. Preserve map meaning

- [x] 1.1 Publish a versioned feature matrix and rebuild the documented 57-case corpus. Track exact, converted and blocked results with localized differences for every case.
- [x] 1.2 Handle isometric collision, rotations, transparency, image animation, templates, terrain, parallax and blend in Tiled. Check reference imagery, polygons and object transforms.
- [x] 1.3 Verify LDtk stored rule output, hidden and overlapping layers, offsets, backgrounds, pivots and external or embedded atlas references. Test missing inputs and oversize rejection.

## 2. Preserve animation meaning

- [x] 2.1 Round-trip Aseprite tags, slices, layers and timings with a local event edit. Check deterministic remapping and deliberate deletion conflicts.
- [x] 2.2 Implement DragonBones mesh deformation, IK curves, nested transforms, atlas and cue conversion. Compare authoring-tool samples at keys, intermediate times and loop boundaries.
- [x] 2.3 Document reviewed conversion choices for skew, color offsets, bounds and blend. Verify the current official Spine terms and record an integration decision with tested authorized interchange and an independent image-sequence route.

## 3. Publish a reviewed revision

- [x] 3.1 Run loss preview on production art and the character rig fixtures. Interrupt an import and verify the prior files, bindings and playable output survive. Compare approved results on all three targets.

## Reference evidence

- The historical map list was unavailable. The replacement corpus in `packages/tools/media/tests/mapCorpus.md` fixes 22 Tiled maps and 35 LDtk levels by source revision. The importer reports nine exact results, eleven conversions and 37 cases requiring review. Of 22 Tiled image windows, 21 matched. One hexagonal turn differed at 606 pixels. All 36,327 stored LDtk placements matched.
- Imported rectangular tiles were checked against Tiled output, Pixi geometry, Box2D ray hits and native macOS GPU readback. Single 60° and 120° turns on hexagonal tile layers still require conversion review.
- The official DragonBones JS and C++ players supplied pose and event references. Across 1,090 poses of the official body fixture, the largest vertex error was 0.0302 source pixels. The comparison covers geometry before rasterization.
- The Spine interchange check used published, licensed PNG frames and test markers. The source editors and mobile hardware were outside these runs.
- An isolated Eggsplode project used its production expressions in layered and untagged drawings with a weighted rig. Four rejected revisions preserved 2,902 files each. A stale build snapshot or read-only target preserved the interrupted revision until recovery could finish. The first disk build after a second interruption succeeded. All three builds delivered identical bytes for two clips, one skin and two skin sets. The 120-step headless replay with four-step rollback ended at `549772c4`.
