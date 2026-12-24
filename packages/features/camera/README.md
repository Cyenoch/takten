# `@takten/camera`

Cameras for `@takten/render`, screen shake, and knowing what is visible.

```ts
const camera = world.spawn();
addTransform(world, camera);
world.add(camera, Camera2D, { viewHeight: 360, follow: player, smoothing: 0.1 });
world.add(camera, CameraShake);

world.set(camera, Camera2D, { deadZoneX: 25, deadZoneY: 15, lookahead: 0.15 });
limitToLayer(world, camera, app.get(Tilemaps).layer(ground));

// What this device shows, outside the World: in a network game every player follows their own character.
const local = app.get(LocalCamera);
local.show(camera);
local.follow(myPlayer);
local.insets = platform.getViewport().safeArea;
platform.onResize(({ safeArea }) => (local.insets = safeArea));
local.strength = settings.shake; // 0 to 1

// Shake when something happened in a step: once, even when a rollback runs the step again.
app.onceEvent(
  Hit,
  (ev) => ev.target,
  (ev) => {
    if (ev.heavy) local.impact(SHAKES.heavyHit, { direction: { x: ev.dx, y: ev.dy } });
  },
);

// Another camera, moved over to in half a second.
local.show(bossCamera, { seconds: 0.5 });

// Pixel art, scaled up by any factor. Names on a layer with `fullResolution` stay sharp.
world.set(camera, Camera2D, { pixelSize: 1 });

// Co-op: keep both players in the picture.
world.set(camera, Camera2D, { group: 1, zoomSmoothing: 0.3 });
for (const p of players) world.add(p, CameraTarget, { radius: 24 });

// Rooms: the camera takes the bounds of the room its target is in.
world.set(camera, Camera2D, { zones: true });
world.add(room, CameraZone, { width: 640, height: 360 });

world.add(waterfall, VisibilityNotifier, { width: 200, height: 400 });
app.get(Visibility).onChange(({ entity, visible }) => setWaterfallSound(entity, visible));
```

- Following with `Camera2D.follow` is part of the simulation. Everything else is presentation and never changes the camera's transform: interpolation, the window's size, `LocalCamera`, framing a group, look-ahead, `offsetX`/`offsetY`, zoom smoothing, zones, blends and shake.
- `LocalCamera` never writes to the World, so state hashes stay equal on machines that show different things. Its follow uses the camera's `smoothing`, dead zone, look-ahead and bounds. Following a target that moves in a straight line at constant speed gives the same path at any frame rate; one that turns within a frame differs slightly at low frame rates.
- **Shake belongs to the device.** `shake`, `kick` and `impact` affect the cameras with `CameraShake` that this device draws, or one of them in split screen. Call them from `app.onceEvent`, never from a system: a system runs again after a rollback, and the shake would start again. `SHAKES` has starting values; ordinary hits should not shake. Trauma decays with `FrameInfo.dt`, so the view stays still while the game is paused or frozen by hit-stop.
- A group frames every `CameraTarget` with the camera's `group`: it zooms out at once, so none of them leaves the picture, and back in over `zoomSmoothing`. `zoom` is the closest it goes, `minZoom` the furthest.
- Zones change bounds over 0.4 s. A blend goes from what was shown, so changing the camera again halfway does not jump; the new camera's bounds apply throughout.
- `limitToLayer` takes the box around the tiles of the map once. Call it again when the layer moves or another map is loaded.
- **Pixel art:** `pixelSize: 1` draws the world with pixels of one unit and scales the picture up, so that all pixels are equally large at 1.5 or 2.37 times, while the view scrolls slowly, zooms, shakes or turns. Set `textureFilter: "nearest"` in `pixiRender`. Without it, or where a pixel would be no larger than one of the device, nothing changes.
  - Things in the world go from pixel to pixel. The view itself moves smoothly, so a target that it follows closely trembles by up to one pixel. With `pixelSnap` the view goes from pixel to pixel as well: the target stands still, and slow scrolling advances in steps of one pixel. Choose by what the player looks at.
  - Parts below a `SortGroup` keep their place on each other. Without one, each entity goes to its own nearest pixel.
  - Text becomes pixels too. Small Chinese text is not readable that way: put it on a world layer with `fullResolution: true`, which is drawn sharp on top, or on a screen layer.
  - Sprites that are turned or scaled by themselves get pixels of the picture, not turned ones. Lights are drawn with the pixels of the picture, post effects at full resolution.
  - It costs one more draw, or four with lights. On a phone-sized view (844 x 390 at 2 pixels per unit, 900 sprites) in WebKit on an Apple M5 Pro, drawing a frame and waiting for the GPU took 0.8 to 1.9 ms without it, and with it up to 0.15 ms more without lights and 0.2 to 0.65 ms more with 8 lights, while other work kept the machine busy. Not measured on phones. `pixels/run.ts --perf` of `@takten/render-pixi` repeats it.
- `LocalCamera.insets` puts the point a camera looks at in the middle of what notches and a permanent HUD leave free. Bounds go first, so at the edge of the map the target can still be covered. Set `LocalCamera.insetsCoverOutside` to let the HUD cover what is outside the bounds instead: the bounds then keep only the free part of the view inside, and the edge of the map comes out from under the HUD.
- Shake may show up to `maxOffset` beyond the bounds, so that a single-screen arena still shakes. With `CameraShake.insideBounds` it stays inside: at an edge it only swings inwards, and where the view is as large as the bounds it does not shake.
- `Visibility` is presentation too, because what is visible depends on the size of the window. Use it for sounds, effects and loading. **Systems must not depend on it:** they would run differently on another screen, in a replay and after a rollback. For enemies that sleep when far away, compare positions in the simulation.

Use `local.raiseShake(trauma, camera?)` to maintain a minimum trauma level across repeated hits. `local.shake` adds trauma. `local.setMotion(camera, { maxTrauma: 0.45, clock: "real" })` caps trauma and lets local follow, framing, and shake continue during a hold. Without an override, the cap is 1 and motion uses scaled time. Pass `null` to reset the options.

## Spatial and mixed views

Install `graphics3D()` after the camera, sprite, asset and transform plugins, before the renderer. It adds `transform3D()` and `camera3D()`. Use `graphics3D({ storage: "presentation" })` for cameras and models that live only in `app.presentation`.

```ts
const eye = world.spawn();
addTransform3D(world, eye, { z: 5 });
world.add(eye, Camera3D, { projection: "perspective", fovY: Math.PI / 3, near: 0.1, far: 100 });
app.get(LocalCamera).setSeat(eye, 0);
```

The camera looks along local −Z with +Y up. Its sampled world pose must be rigid, including all inherited transforms. Scale must be within 1e−9 of one on each axis. Use a vertical angle in radians between 0 and π, or `{ projection: "orthographic", height: 3.6 }` for a full vertical span in world units. Both modes require finite `0 < near < far`.

Both camera kinds use the same viewport fractions, `applySplitScreenLayout`, layer mask, `active`, `order` and `LocalCamera.show`. Both support follow and camera blends. Shake and parallax use planar views. Bind a camera to a player with `setSeat(camera, index)` and share it again with `setSeat(camera, null)`. For presentation cameras use `app.get(LocalCamera).presentation`.

Canvas cameras draw in ascending order and then by entity slot. Active presentation views take priority over game views. The first canvas view is primary, with a full-canvas 2D fallback. Cameras with `RenderTarget2D` in either World draw to textures first, including when another camera is selected locally. For equal order and slot, the game target precedes the presentation target. Look up effects through `worldOfCamera(view, app.world)`.

### Local 3D range

Call `app.get(LocalCamera).setRange3D(camera, range, { seat, destination })` for game cameras or use `app.get(LocalCamera).presentation` for presentation cameras. The destination defaults to `"canvas"` and can be a named target handle. Pass `null` to restore the authored lens.

All distances are forward depths in world units. Choose `far > near`, `0 <= horizonStart < horizonEnd <= far`, `0 <= shadowFadeStart < shadowDistance <= far` and `shadowStrength` in [0, 1]. A zero strength disables shadows. The tuple is validated before installation. A compatible blend starts from the last displayed sample. Read its effective far plane from `view.projection.far` and the other fields from `view.range`. Use `screenRay3D` for the corresponding off-axis ray distances.

## Visual-angle shake

Set `local.visualShake` to author positional shake and the corner displacement caused by roll in visual degrees. Keep `CameraShake` on the camera and call `local.shake(trauma)` as before. Use `kickDegrees(dx, dy, camera?)` for directional impulses measured in visual degrees along the world axes.

```ts
local.visualShake = { offsetDegrees: 0.45, rollDegrees: 0.25 };
local.shake(0.65);
local.kickDegrees(0.3, 0);
```

The existing `kick` and `impact` still take world units for the kick. On an angular canvas view the new limits cap their combined displacement with shake. Set `local.visualShake = undefined` to restore the `CameraShake.maxOffset` and `maxRotation` limits. Texture targets use world-unit motion. Set `local.presentation.visualShake` for cameras in the presentation world.

The camera uses the host's device pixel ratio and physical DPI where available. The fallback estimates full display size and viewing distance based on phone, tablet, desktop or TV. Override `physicalDpi`, `viewingDistanceCm` or `deviceClass` when you know the setup. Each frame uses the current display and each view's own dimensions. Translation is capped at 6% of the viewport's shorter side, and pixel-snapped views stay on their pixel grid within the cap. `local.strength` scales the angular motion live, and the platform's reduced-motion preference suppresses it.

## Authoritative world view rect and safe area

Do not derive world-space camera edges (`viewEdge`) separately from `Camera2D`: use `@takten/camera` so gameplay rules, visibility/spawn checks, and HUD framing share the exact same projection (`cameraView` / `View2D` / `LocalCamera.insets`):

- `viewWorldRect(view, options?)` projects any `View2D` (from `render.views` or `cameraView`) to a `WorldViewRect` (`x`, `y`, `width`, `height`, `minX`, `minY`, `maxX`, `maxY`, `center`, `zoom`, `rotation`, `corners`, `screenRect`). Pass `insets` (and `canvasSize` for canvas-wide margins), `viewportInsets`, or `worldInsets` to trim the rect inward.
- `cameraWorldRect(world, camera, size, options?)` computes the deterministic simulation-time `WorldViewRect` of a `Camera2D` entity from its `Transform2D`, `offsetX`/`offsetY`, `zoom`, `rotation`, `viewHeight`, `fovMode`, `minVisibleWorldSpan`, `viewport*`, `bounded` limits, and optional HUD/safe-area insets.
- `cameraViewRect(cam, pose, size, options?)` wraps `cameraView` directly for custom poses.
- `renderedViewWorldRect(app, options?)` returns the live `WorldViewRect` of the rendered view (incorporating `LocalCamera` follow, shake, blends, `CameraZone`, group framing, and `LocalCamera.insets` / per-camera `setInsets`). Pass `{ safeArea: false }` for the full viewport bounds or `{ worldInsets }` for an extra world-space margin.

```ts
// Deterministic gameplay check (simulation system, using a fixed logical reference size):
const spawnRect = cameraWorldRect(
  world,
  camera,
  { width: 1280, height: 720 },
  {
    insets: { top: 64 },
    worldInsets: { left: 16, right: 16 },
  },
);

// Presentation / HUD check using the currently rendered view and LocalCamera.insets:
const safeRect = renderedViewWorldRect(app);
```

## Displayed and provisional views

`renderedView(app, { world, camera, destination })` selects a completed pass by World, full entity ID and either `"canvas"` (the default) or a texture handle. Omitting the address selects the first displayed canvas view. Missing, released and never drawn views return `undefined`. A held texture retains its last successful view, including its lens and pick ray. `Render.views` and `Render.targetViews` are the candidates for the current frame. Use `preparedView(app, { world, camera, destination })` after view preparation to lay out HUDs and effects for the upcoming draw. A custom renderer calls `publishTarget` after writing each texture and `publishCanvas` after presenting.

`renderedViewWorldRect(app, options)` accepts the same address and requires a 2D result. With no address it also supports the initial default viewport. For first-frame layout call `provisionalView2D(world, camera, { x, y, zoom, rotation }, render.size, local)` with a desired center including offsets and the full logical canvas size. Use `local.presentation` for a presentation camera. The camera supplies its normalized viewport and bounds. For initial group framing include `members` in the pose with the IDs of the camera targets. Apply `worldToViewport(view, x, y)` for viewport-local pixels, or `viewWorldRect(view)` for corners. Neither operation advances camera motion.

## Following a 3D subject

Register `camera3D()` (included by `graphics3D()`) and attach `CameraRig3D` beside `Camera3D`. The camera's own rigid transform supplies the shot when the subject is absent. A follow rig looks from `offsetX/Y/Z` toward the pivot. An orbit rig uses yaw around +Y, elevation above the horizontal and distance from the pivot. Both sets of offsets use `frame: "world"` by default. Choose `"subject"` to rotate them with the rigid subject.

```ts
world.add(camera, CameraRig3D, {
  subject: player,
  mode: "orbit",
  pivotY: 1.4,
  pitch: 0.3,
  minPitch: -0.2,
  maxPitch: 1.2,
  distance: 5,
  minDistance: 1,
  maxDistance: 8,
  smoothing: 0.12,
  clock: "scaled",
  protect: true,
  margin: 0.04,
  recovery: 0.2,
});
const local = app.get(LocalCamera);
local.setSeat(camera, 0);
local.show(camera, { seconds: 0.35, clock: "real" });
```

Use `local.presentation.bind3D(camera, { world: app.world, entity: player, exclude: [vehicle] })` for a presentation camera tracking a game body. Pass null to restore the authored binding. Protection requires Physics3D. The subject body, additional excluded bodies or colliders and sensors are ignored. The unsigned 16-bit `layers` and `mask` select solids. The conservative oriented box encloses the eye and full near plane plus margin. Inspect `cameraShot3D(view)` for the pivot, desired and resolved eyes, dimensions, obstruction, collider and committed step. An uncommitted scene shows the requested shot. A blocked origin rechecks the previous eye before collapsing to the pivot.

In the spatial editor, select the camera and enter camera preview. Drag to orbit and scroll to change distance. The overlay reports the last displayed shot. Protection queries the current document through `Physics3D.preview` at step zero. Moving a door updates the safe distance immediately, even with recovery enabled. The shot omits the simulation step. Leaving preview restores the editing view and drops the temporary orbit.

Route gestures through the UI input router. After UI consumption, select the topmost eligible view with `viewAt(render.displayedViews, x, y, seat)`. Use the view's owning World to select `local` or `local.presentation`, then call `orbit(view.camera, { yaw, pitch, distance, seat })` with deltas in radians and world units. A texture requires an explicit numeric `destination`. Use `screenRay3D` on the displayed sample, validate the chosen world action and send that action once through the game's recorded command. Replay reads the command directly.

A held texture accumulates gestures until its next successful draw. Each gesture belongs to the camera, subject and timeline at input time. Restoring a snapshot, replacing the subject or snapping either transform discards earlier deltas. New input after the change applies on the first redraw.

A spatial switch begins at the last displayed pose and lens, including on interruption. Changing World, seat, destination, dimension or projection cuts immediately. Spatial blends inherit the destination motion clock. Planar blends default to real time. Both accept `clock: "scaled"` to follow game time.
