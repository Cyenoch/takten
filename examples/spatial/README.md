# Foxfire

Catch ten gold fireflies in fifteen seconds. Tap a glowing stone, tap its floating number, or press **1–4**. Your first move starts the clock. Change direction at any time. Press **R** or use **Restart** for another round.

Run from the repository root after installing the workspace dependencies.

```sh
bun run takten dev examples/spatial
```

Watch the owl on the left bank. It spreads its wings when the fox runs and jumps each time you catch a firefly. For a closer look, start the perch scene and press **2**. The same hunt runs behind the close-up. Press **R** to return to the clearing.

```sh
bun run takten dev examples/spatial --scene scenes/perch.scene
```

## Edit the clearing

Open `scenes/meadow.scene` to edit the orthographic camera, image-based lighting, sun, island, fox transform, animation clips and firefly. The project registry in `src/authoring.ts` shares layer names with the runtime. Play from Start to run the hunt. The start scene, `scenes/clearing.scene`, sets the first gold stone on the simulation entity named `fox`. The four positions and the win condition live in `src/rules.ts`.

`src/main.ts` installs the transform, assets, sprite and camera plugins before `graphics3D()` and the selected renderer. The graphics plugin supplies the spatial camera and transform systems. `src/renderer.ts` loads the authored meadow into `app.presentation` and binds the imported Fox model to the authored transform. The stone pads, bankside trees and ripples use repeated primitives. The firefly is a billboard carrying a point light.

The main camera draws the meadow. `project3D` places each touch target in logical screen pixels before the HUD applies its scale. A second camera sees only the portrait layer. Its `RenderTarget2D` writes a transparent 256 × 192 texture every fourth display frame. A screen-space `Sprite` holds that image between updates. Both cameras run on the same Takten frame schedule. Scene cleanup releases the presentation entities, HUD, catch listener and outstanding selections.

## Edit one eye

Run `bun run takten editor examples/spatial` and open `assets/head.voxel`. The owl's pupils are separate paint operations on a solid 12 × 10 × 6 head. Select `eye.left` on the owl's left (the viewer's right). Lowering its offset from `[8, 5, 5]` to `[8, 4, 5]` moves the pupil down one cell. Each cell measures 5 cm.

To preview the same edit from the command line, use the saved project files.

```sh
echo '{"file":"assets/head.voxel","topic":"cost"}' | bun run takten voxel inspect - examples/spatial --source disk --json
echo '{"command":{"name":"voxel.edit","input":{"file":"assets/head.voxel","changes":[{"kind":"move","part":"eye.left","by":[0,-1,0]}],"guards":{"within":{"min":[8,4,5],"max":[10,7,6]},"protectParts":["eye.right"],"preserveSilhouette":["front","side","top"]}}}}' | bun run takten voxel preview - examples/spatial --source disk --json
```

Check `editDiff` for four recolored cells, zero added or removed cells, and zero changes to the protected right eye or the three silhouettes. The six sides still carry 504 exposed cell faces on 12 triangles. To apply the preview, pass its command in a `commands` array to [`takten apply`](../../packages/tools/cli/README.md) with the reviewed revision.

## Animate the owl and fox

The models importer in `takten.json` compiles each model with its matching motion document. The animation registry in `src/authoring.ts` supplies the clip and state machine editors. The default game loads `scenes/roost.scene` into the simulation when either the clearing or the perch opens. It binds `owl.voxel` and `head.voxel` by asset path in `src/renderer.ts`.

- `motions/owl.motion3d.json` gives the body, neck and two wings their pivots. The body and wings of `assets/owl.voxel` have rigid joint bindings. The separate head follows the neck through the `head` socket and `SocketAttachment3D`.
- `assets/owl.machine.json` starts in **Watch**. A destination sets `moving` and starts **Flutter**. The `Caught` event triggers **Cheer**, which plays once and returns to the state selected by `moving`. Each state uses a `.clip.json` file that names its model and take.
- `motions/fox.motion3d.json` adds a one-second **Head turn** on `b_Head_05` to the imported **Survey**, **Walk** and **Run** clips. The head rotates 30 degrees around its local Z axis at the midpoint and returns to its rest pose. The preview command below saves all three poses in one PNG.

```sh
echo '{"file":"motions/fox.motion3d.json","topic":"clips"}' | bun run takten motion inspect - examples/spatial --source disk --json
echo '{"file":"motions/owl.motion3d.json","topic":"clips"}' | bun run takten motion inspect - examples/spatial --source disk --json
echo '{"file":"motions/fox.motion3d.json","clip":"turn","targets":["b_Head_05"],"times":[0,0.5,1],"images":"strip"}' | bun run takten motion preview - examples/spatial --source disk --json
```

## Clocks and replay

`configure(options, start, mode)` accepts three configurations. The tests pass the mode through the public `createTestGame` entry. To run a different configuration in the browser, change the default for `mode` in `src/main.ts` before starting the game.

| Mode                   | What a snapshot contains                                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `simulation` (default) | The hunt, the fox's animation clock, the owl's state machine and its attached head. Live frames interpolate between completed steps. A pause or seek shows the selected step. |
| `presentation`         | The hunt. Only the fox and meadow appear in this mode. Playback advances in the presentation World with scaled frame time and holds during a scrub.                           |
| `planar`               | The same simulation layout as `presentation`. A headless replay can verify every step without the spatial enhancement.                                                        |

The fox blends **Survey** into **Run** as its stride increases. After the first catch, **Head turn** takes over from **Survey** for the rest of the round. Both views use one absolute sample from `sampleModelAnimation3D` on a refresh frame. A late model joins at the current time. A single step advances each clock once. During a rollback, the clip and stride follow the restored hunt, and `onceEvent` suppresses duplicate catch flashes.

The UI consumes button presses first. The remaining pointer events go through `viewAt` for seat zero and the displayed view's asynchronous pick. The input hook checks the current timeline, scene, live entity and catch count before recording a stone number. A newer command supersedes a pending pick. A miss, an unavailable device or a stale result contributes no command. Keyboard and HUD controls use the same one-step input. Replay takes over input sampling until the player is disposed.

To save a played round, open the development URL with `?debug`, play, and call `engine.saveRecording()` in the browser console. Use the path of the downloaded file in the replay command.

```sh
bun run takten replay /tmp/hunt.replay examples/spatial --json
bun run takten run examples/spatial --seed 42 --steps 150 --synctest 12
bun run takten check examples/spatial
bun test examples/spatial
```

## Build and capture

Web, WeChat and Douyin use the Pixi renderer with 3D enabled. Their packages contain the three compiled models, textures, buffers, playback clips and state machine. The headless renderer exposes model metadata for replay tests. The native desktop build selects `src/renderer.native.ts` and runs the same rules with numbered 2D controls. Its two PNGs provide the backdrop and the firefly icon.

The HUD accounts for the safe area and host menu while the numbers stay aligned with the 3D camera. Tapping the second stone scored one point in the WeChat and Douyin developer tools, Safari on an iPhone 17 Pro Max simulator and Android System WebView on a Pixel 10a emulator. The WeChat run used a game test account. On that Android emulator, Chrome 149 drew the scene into a WebGL buffer but showed a black screen.

```sh
bun run takten build examples/spatial --target web
bun run takten build examples/spatial --target wechat
bun run takten build examples/spatial --target douyin
bun run takten build examples/spatial --target native
bun run takten screenshot examples/spatial --size 1280x720 --seed 42 --script examples/spatial/scripts/hunt.ts --out-dir /tmp/foxfire
bun run takten screenshot examples/spatial --scene scenes/perch.scene --size 960x720 --seed 42 --script examples/spatial/scripts/perch.ts --out-dir /tmp/foxfire
bun run takten screenshot examples/spatial --size 1920x800 --step 68 --out /tmp/foxfire-wide.png
```

The hunt script taps a stone at **1280 × 720**, follows the projected buttons to victory, then presses **Play again**. It saves the opening, first catch, owl's jump, win and restarted round. The perch script captures the owl watching, flapping, jumping and landing.

The following budget covers the default WebKit audit at 1280 × 720 with a device pixel ratio of 2. Steps 121 and 125 refresh the portrait. The other six frames reuse its texture. All eight retain the directional shadow map, both camera targets and the environment filter's source and prefiltered cube maps. Resolution and quality affect the byte estimate.

```sh
bun run takten audit render --project examples/spatial --source disk --steps 120 --frames 8 --seed 1 --rendered --max-draws 30 --max-target-bytes 102300656 --max-over16-fallbacks 0
bun run takten audit render scenes/perch.scene --project examples/spatial --source disk --steps 30 --frames 2 --seed 42 --rendered
```

## Art

The [Khronos Fox](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/6927e3f720516e33929f0361d564a2c075f4b3d2/Models/Fox) comes from the [pinned binary](https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/6927e3f720516e33929f0361d564a2c075f4b3d2/Models/Fox/glTF-Binary/Fox.glb). PixelMannen contributed the model under CC0. The rig and animations by tomkranis and the glTF conversion by @AsoboStudio and @scurest use CC BY 4.0. [Fox credits and license links](licenses/Fox.txt) ship through `licenses.assets` in `takten.json`.

The original GLB has SHA-256 `d97044e701822bac5a62696459b27d7b375aada5de8574ed4362edbba94771f7`. The owl, its motions and the dusk and firefly textures were made for this example and share the repository's Apache-2.0 license.
