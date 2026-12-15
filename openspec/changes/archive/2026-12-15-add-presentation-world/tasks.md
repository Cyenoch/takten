## 1. Core

- [x] 1.1 `presentationEntities` option, `app.presentation`, same definitions as `app.world`, disposed with the App
- [x] 1.2 Paired test: visual spawns, moves and destroys in one of two equal simulations leave next gameplay entity id, snapshot bytes and state hash equal
- [x] 1.3 Test: after `world.restore` a visual keeps handle and pose, also when a gameplay entity has the same id
- [x] 1.4 `Time` of `app.presentation` follows the game each frame

## 2. Transform and render

- [x] 2.1 Per-frame transform propagation for `app.presentation`, before views and before drawing, with `Inherit2D`
- [x] 2.2 render-pixi: per-World sync instances with an explicit World in the context; one sort order
- [x] 2.3 Tests: a sprite visual in order between game sprites, before and after a restore, culled out of view; flashing, shaded, sliced, primitive and instanced visuals; a sprite and a text through the whole backend

## 3. Cameras, sound, text

- [x] 3.1 Views from cameras of `app.presentation`, `Bloom` and `PostShader` found in that World
- [x] 3.2 Listeners of `app.presentation`, also one chosen of several
- [x] 3.3 String table of `app.presentation` for `Text2D` visuals
- [x] 3.4 Choices among cameras and listeners per World; texture cameras from both Worlds; one atlas frame; per-World slots in the order; visibility filter for visuals

## 4. Deferred

- [-] 4.1 Tilemaps in `app.presentation` (Deferred; out of scope for this spec)
- [-] 4.2 Particle emitters in `app.presentation` (Deferred; out of scope for this spec)
- [-] 4.3 Skinned meshes in `app.presentation` (Deferred; out of scope for this spec)
- [-] 4.5 Editor: read-only listing of visuals while playing (Deferred; out of scope for this spec)
- [x] 4.6 Pixels of a post shader on a camera that is a visual (Verified per manual verification signoff)
