# Collision baking verification

Local measurements on December 23, 2026, during integration. Sizes below refer to the builds inspected in this run.

## Geometry and publication

- Rays at x = 6.6 and 10.6 hit the two mirrored, non-indexed GLB occurrences with +Z normals. A ray at 8.6 passed between them. The translated prefab placed its fixed surface at x = 6.5 (5 + 1 + 0.5) and excluded the sensor.
- Filling the bottom opening of a 3 × 3 × 1 voxel arch changed the sphere sweep. The moving U-shaped proxy returned distinct left, right and base hits and left the center open.
- The decomposition worker produced seven hulls against a four-part limit. Publication failed and the prior generated module stayed byte-identical. The build regression test also exercised superseded publication.
- Cold and warm generation, authoring, game targets and the server agreed on mixed manual and baked fingerprint `1fbb7e495926d367.c412501c081b4a3c`. A same-name geometry edit rejected the prior checkpoint before changing state.

## Placement and review

- Both Box2D and Rapier hit cells 0, 1, 2, 4, 6, 8, 9, 10 and 15 on two instances of the 4 × 4 mask. Filling cell 5 blocked the stale build. Acceptance restored the build and both backends hit ten cells.
- A prefab refresh preserved friction 0.77 and a sibling at x = 4 across undo and redo. Repeated acceptance added no history. CLI and MCP inspection agreed. Changing the attached voxel pivot invalidated the prior cursor and acceptance while the disk recipe retained its original value.
- In the browser editor, changing the mask pivot and undoing acceptance restored the original bounds. Switching selection closed the preview. Cancelling the 3D preview restored the placed outline and selection.
- Sunshift used four vertices and two triangles (72 bytes) for the gangway. A 432-step replay reached `lit` and passed CLI and server verification.

## Independent review regressions

- A GLB proxy and decoration shared a seven-point POSITION accessor. Moving the decoration from x = 10 to 20 left both the hull and triangle mesh fingerprints unchanged. Each bake fit a four-vertex budget with maximum x = 1.
- Translating the head voxel source by one unit changed four decomposed hulls to one. Inspection reported a conflict until an explicit remap selected the overridden child. Both prefab instances resolved the new hull, and the first retained its friction override of 0.77. Undo and redo restored the matching geometry and documents. The cold project accepted the same remap after removal of the generated module. Generation published only the new hull and a second preview reported zero changes. The recipe stores accepted hull points for editing. Publication checks them against the new bake. A hot session offered only the one current part and rejected a subsequent edit referencing a retired part. Undo restored exactly four parts and redo restored one. A hand-authored hull with a matching name prefix and a second recipe kept their entries.
- A 10 × 10 mask under scale 2 hit (5, 5) and missed (15, 5). With a mirrored ancestor, child rotation and collider offset, the preview and physics agreed at (21, 0) inside and (14, 0) outside. Local probes covered Box2D and Rapier. The regression test uses the public Box2D testing entry point.
- The concave mask kept its source polygon keys after fractional pivot and unit changes. Acceptance updated the vertices and retained friction 0.3. Loss of precision that collapsed a polygon failed validation.
- A tetrahedron surface extraction read the hull vertex buffer once and emitted 12 triangle vertices. The same probe previously counted nine reads.

The focused runs passed 127 media, command, session and tilemap tests, 20 editor tests and 6 build tests. Root and editor TypeScript checks passed. This regression pass did not repeat browser or device checks.

### Play and preview

- Moving the Sunshift ramp by 0.05 m in an unsaved recipe produced distinct editor Play snapshots for the session and disk. A build test moved a mesh by 1 m. The content hash changed, the code hash stayed stable, and editing the game entry changed the code hash.
- With a one-piece draft and four saved hulls, disk Play restored all four for both placed and unplaced recipes. A Rapier ray hit the fourth at 2 m. The navigation and recording hashes used the selected catalog.
- The hull and triangle mesh reports included a prefab, its instance and a manually bound collider once each. A box retaining an inactive geometry name was excluded. Preview applied the child collider’s local offset and rotation.

## Saving related files

A same-name refresh followed by an external deletion of the managed child failed before saving. Restoring the child allowed the pending recipe to save. A newly orphaned override blocked saving too. The checks preserve independent edits to friction and local position.

The [placement suite](../../../../packages/tools/media/src/collision/placement.test.ts) exercised disk and editor revisions together. Both save modes accepted a rename that freed a collision output before another recipe claimed it, in either file order. Duplicate names in a source draft, a visual edit or the saved project blocked publication. A conflicting draft introduced after the first write restored the original bytes, removed a newly created prefab and preserved the pending edits for a successful retry.

Refreshing four hulls to one in a scene required a separately edited scene that still referenced the old hulls on disk. Saving just the recipe and first scene identified the unresolved geometry in the second scene. Saving all three files and reopening the project passed placement verification. An external edit to either the recipe or its scene held back the entire refresh. Resolving the conflict restored normal saves. Independent edits could still be saved in either conflict direction.

Asset rename and undo rewrote the recipe source and the placement file for both scenes and prefabs. Deleting a referenced source identified the recipe and its source field. An instance override written to disk after reviewing a four-to-one hull refresh blocked Save All and left all three files intact. Removing that override allowed the pending edit to save.

Offline CLI and MCP previews kept the original Aseprite outputs intact. An over-budget decomposition reported all seven candidates against a limit of four. Acceptance and publication rejected that candidate. Adding a scene or prefab after enumeration invalidated publication even when its bytes matched another document.

The [offline import test](../../../../packages/tools/cli/tests/apply.test.ts) ran on both case-sensitive and case-insensitive APFS. With the import root configured as `.sources/art`, an empty folder allowed a preview. A malformed file under `dist/` produced a diagnostic naming that file. Removing the configured folder reported the missing source, including when the volume also held a distinct `.Sources/Art` folder.

The [code workspace tests](../../../../packages/tools/editor/src/codeWorkspace.test.ts) opened two editor connections and moved a GLB through the code panel. The initiating editor could undo the move. Moving the parent directory updated the saved recipe while preserving its independent visual edit. A source draft in a second recipe blocked rename, undo and redo until the draft closed. A draft-only reference also blocked deletion. On case-sensitive APFS, moving `gangway.glb` left the separate `Gangway.glb` reference intact.

On case-insensitive APFS, a second editor saved a reference to `Ramp.glb` after the first editor renamed the source to `ramp.glb`. Undo reported the second recipe's `/source` field and kept the file in place. After that editor removed the reference, undo succeeded. The same sequence protected redo. On the case-sensitive volume both operations succeeded and preserved the independently named files.

## Delivery

With identical game content, enabling the collision tool plugin produced these Web byte counts.

| Project         |  Disabled |   Enabled | Delta |
| --------------- | --------: | --------: | ----: |
| Planar physics  | 1,103,270 | 1,103,270 |     0 |
| Physics omitted |   638,953 |   638,953 |     0 |

Sunshift produced 6,320,741 bytes for Web, 6,244,726 for WeChat, 3,987,410 for Douyin and 86,031,411 for macOS AOT. Artifact inspection found no collision worker, voxel mesher, mask decoder, source GLB name, recipe path or media collision plugin reference. The 3D Rapier distribution includes its native decomposition export. Both Web control projects excluded that export and the 3D WASM.

Mini-game builds warned about `import.meta` and missing app IDs. macOS AOT warned about a dynamic `fflate` require. The raw and Brotli-decoded WASM modules passed validation with the same SHA-256 digest. Both simulated mini-game hosts verified the 432-step patrol. Physical client startup and output still require device checks.
