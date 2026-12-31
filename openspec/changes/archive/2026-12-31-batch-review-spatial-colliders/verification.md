# Spatial collision review verification

Run on December 31, 2026, with Bun 1.5.0 on macOS arm64.

## Placement and physics

The [review tests](../../../../packages/tools/media/src/collision/review.test.ts) placed two hulls in one prefab used twice in a scene. Preview reported three commands, six occurrences, 16 vertices, 24 triangles and 192 stored bytes. Both children survived a refresh alongside an unrelated marker and a friction override of 0.77. Two clients submitted the same review in opposite recipe orders. One edit succeeded, the other reported a revision conflict and the session gained one history entry. Undo restored both previous placements and the catalog fingerprint. Redo restored the reviewed geometry. Previewing and accepting the current state added zero commands and zero history entries.

The normal build produced the reviewed catalog fingerprint after saving. A Rapier ray from (−4, 0.25, 0) along +X hit the original shapes at 2.7, 4.7, 12.7 and 14.7 m. After refresh and save, the hits moved to 1.7, 5.7, 11.7 and 15.7 m. Both headless recordings passed replay verification.

A contested child named both recipes and the prefab entity. Removing a referenced child pointed to the instance override. Remapping the replacement to its old ID preserved the override. Changing the proxy or the remap invalidated the review. The rejected attempts preserved documents and history. An unrelated placed recipe with a damaged proxy still supplied its accepted shape for editing. Selecting the damaged proxy or running the normal build reported its path.

## CLI and MCP

The [CLI tests](../../../../packages/tools/cli/tests/collision.test.ts) used the executable and the SDK's stdio connection to `takten mcp`. Single and combined reviews matched across clients for both `--source disk` and `--source session`. An unsaved voxel pivot moved the minimum X from −0.3 m to 0 m in the session. Both clients reported 12 vertices, 14 triangles, 168 bytes and four occurrences for the combined selection.

Renaming a GLB node from `Ramp` to `Deck` preserved its physical fingerprint but changed the source digest. Both clients rejected the previous cursor and identified the changed proxy on acceptance. A fresh CLI preview followed by MCP acceptance changed both recipes and the prefab together. Saving these files with the edited voxel left `scenes/other.scene` dirty. After closing the live session, `takten types` and a fresh disk preview confirmed zero pending changes.

The selection accepts 1–16 unique spatial recipes. A single file and the same one-item selection produced the same candidate. A multi-recipe candidate carries the ordered source digests with the operation hash so another process can locate a stale proxy. A 100-box triangle mesh reconstructed from pages of at most 64 KiB matched the accepted vertices and indices. Changing the focused recipe rejected the cursor. The tests also covered empty, duplicate, mixed and oversized request forms, an over-budget hull and two recipes sharing a proxy with different byte limits.

At the selection limit, 16 triangle mesh recipes shared one GLB and one prefab. The CLI result and MCP `structuredContent` matched across reversed inputs. The full report occupied 15,011 bytes and the MCP text summary occupied 1,333 bytes. A seventeenth selection failed at `/recipes` before any write. Accepting the 16 reviewed entries changed 17 files, including the prefab. After regeneration and reopening, the preview reported 32 uses and zero changes.

## Editor

The browser editor ran in Chrome using the project's `TestEditor` fixture. Two saved placements and a new recipe shared a prefab. The author chose `guard` for the new destination and used **Keep child** to resolve an override when four hulls became one. The unresolved review disabled acceptance. The corrected review reported three parts, six uses, 24 vertices, 36 triangles and 288 bytes. Switching recipe details and toggling the source reused the same preview.

Closing and reopening the panel preserved the initial documents and history. **Accept 3** created one edit on the reviewing connection, observed from a second client. Command+Z restored all three recipes, the prefab and the scene. Command+Shift+Z restored the accepted state. Command+S followed by a CLI disk preview showed six uses and zero changes.

Light and dark screenshots and element bounds were checked at 1440 × 900, 920 × 720, 760 × 640, 520 × 720, 420 × 720, 360 × 640 and 320 × 568 CSS pixels. The panel stayed inside the canvas and clear of the toolbar. The browser runs reported no warnings or errors.

A previously placed 3 × 2 mask retained its child ID when its pivot moved from (0, 0) to (0.5, 1). The 2D panel reported six occupied pixels, zero holes, four vertices and two triangles. Undo, redo, save and a fresh disk preview passed. The [overlay tests](../../../../packages/tools/editor/src/client/viewport/collisionOverlay.test.ts) also checked Box2D hits under scaled and reflected parents. Native desktop and physical phone testing remain unverified.

## Targeted checks

The four-worker collision run passed 40 tests with 456 assertions. The CLI comparison and save scenarios took 13.75 s and 7.95 s with the original 30 s limit per scenario. Three existing CLI collision regressions and two overlay tests also passed. The 45 tests made 491 assertions in total. Targeted TypeScript, lint, formatting and strict change validation passed.

```fish
bun test --parallel=4 packages/tools/cli/tests/collision.test.ts packages/tools/media/src/collision/{bake,review,placement}.test.ts
bun test packages/tools/cli/tests/apply.test.ts -t 'planar inspection|over-budget parts|offline CLI and MCP edits resolve collision imports'
bun run test packages/tools/editor/src/client/viewport/collisionOverlay.test.ts
openspec validate batch-review-spatial-colliders --strict --no-interactive
```
