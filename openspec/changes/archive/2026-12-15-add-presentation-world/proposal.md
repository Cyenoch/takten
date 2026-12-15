## Why

A game that builds its picture from entities of its own (actors, effects, markers that follow simulation state with interpolation) has to put them in the recorded World today, because render backends draw only that World. Those entities are created and posed between steps, so recorded state hashes no longer match a replay, and a restore takes them away or brings back old ones while the game still holds their handles. Editor time travel, rollback and replays then diverge or fail for such games.

A tag on entities of the recorded World cannot solve this: spawning a tagged entity still moves the slot allocator, the generations and the order of dense rows, so the id of the next gameplay entity and the state hash would depend on what was shown.

## What Changes

- `@takten/core`: `createApp({ presentationEntities })` allocates a second World, `app.presentation`, with the same registered components, relations and resources as `app.world`. It is never snapshotted, hashed or restored, is not part of recordings, and no step system is given it. Its `Time` follows the game every frame.
- `@takten/transform`: transforms of `app.presentation` (with `ChildOf`, `CopyTransform`, `Inherit2D`) are propagated before the cameras look and again before drawing, also while paused. A visual is drawn where it was put, never between two steps.
- `@takten/render-pixi`: `addSync(create, { presentation: true })` runs a sync a second time for `app.presentation`, with that World in its context (`worldOf(context)`); its nodes go into the layers and the sort order of the game's. On for sprites (with materials, slices, outlines, afterimages, flashes, sort groups), shapes (with `InstancedMesh2D`) and text. What syncs of both Worlds share, like the glyph atlas, begins its frame once. Two entities with the same id are two in the order, each with its parts together. `setEntityVisibilityFilter(filter, "presentation")` hides visuals without touching entities of the game. Visuals out of every view are left out like the game's.
- `@takten/camera`, `@takten/render`: cameras of both Worlds are followed every frame. Cameras that draw into a texture do so whichever World they are in. The canvas shows the cameras of `app.presentation` while any of them is to be shown there, and those of the game otherwise; the two are never mixed on one canvas. A view says which World its camera is in (`View.cameraWorld`, `worldOfCamera`), and post effects are read there. Choices among cameras belong to a World: `LocalCamera` for the game, `LocalCamera.presentation` for visuals.
- `@takten/audio`: while `app.presentation` has an `AudioListener2D`, the game is heard from the listeners there. Choices among listeners belong to a World: `listenTo(entity, "presentation")`.
- `@takten/text`: the string table of `app.presentation` is set up like the game's, for `pinText(app.presentation, ...)`.
- `@takten/tween`: nothing to change. `PresentationTweens` writes through callbacks of the game and runs before the transforms of visuals are propagated.

## Deferred

- Tilemaps and particle emitters in `app.presentation`: their services keep one state per App and their systems run in steps of the game's World. A floor and a burst that every replay of the same inputs shows alike are game state: entities of `app.world`, spawned in step systems.
- Skinned meshes in `app.presentation`: no game needs them as visuals yet.
- `Parallax` on visuals, picking visuals in the editor, listing them in the editor.
- `RenderFeature.isActive` and the viewport HUD still get or compare a camera entity without its World; no feature reads it there today.
- `Tween` components on visuals (the component player runs in steps); use `PresentationTweens`.

## Impact

No change to `@takten/ecs`. Without `presentationEntities` nothing is allocated and nothing changes. Games must not pass entity ids between the two Worlds, relate entities across them, or read `app.presentation` in a step system.

## Status

Implemented as listed under "What Changes", each with a test. Not checked: pixels of a post shader on a camera that is a visual (only that the effect is found), and a real game.
