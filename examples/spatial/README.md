# Foxfire

Catch ten gold fireflies in fifteen seconds. Tap a glowing stone, tap its floating number, or press **1–4**. Your first move starts the clock. Change direction at any time. Press **R** or use **Restart** for another round.

![The fox reaches the second stone as the next firefly appears on the third.](../../docs/images/foxfire.png)

Run from the repository root after installing the workspace dependencies.

```sh
bun run takten dev examples/spatial
```

## Edit the clearing

Open `scenes/meadow.scene` to edit the orthographic camera, image-based lighting, sun, island, fox transform, animation clips and firefly. The project registry in `src/authoring.ts` shares layer names with the runtime. Play from Start to run the hunt. The start scene, `scenes/clearing.scene`, sets the first gold stone on the simulation entity named `fox`. The four positions and the win condition live in `src/rules.ts`.

`src/main.ts` installs the transform, assets, sprite and camera plugins before `graphics3D()` and the selected renderer. The graphics plugin supplies the spatial camera and transform systems. `src/renderer.ts` loads the authored meadow into `app.presentation` and binds the imported Fox model to the authored transform. The stone pads, bankside trees and ripples use repeated primitives. The firefly is a billboard carrying a point light.

The main camera draws the meadow. `project3D` places each touch target in logical screen pixels before the HUD applies its scale. A second camera sees only the portrait layer. Its `RenderTarget2D` writes a transparent 256 × 192 texture every fourth display frame. A screen-space `Sprite` holds that image between updates. Both cameras run on the same Takten frame schedule. Scene cleanup releases the presentation entities, HUD, catch listener and outstanding selections.

## Clocks and replay

`configure(options, start, mode)` accepts three configurations. The tests pass the mode through the public `createTestGame` entry. To run a different configuration in the browser, change the default for `mode` in `src/main.ts` before starting the game.

| Mode                   | What a snapshot contains                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `simulation` (default) | The hunt and its animation clock. Live frames interpolate between completed steps. A pause or seek shows the selected step.               |
| `presentation`         | The hunt. The spatial components live in the presentation World, where playback advances with scaled frame time and holds during a scrub. |
| `planar`               | The same simulation layout as `presentation`. A headless replay can verify every step without the spatial enhancement.                    |

The fox blends **Survey** into **Run** as its stride increases. Both views use one absolute sample from `sampleModelAnimation3D` on a refresh frame. A late model joins at the current time. A single step advances each clock once. During a rollback, stride follows the restored hunt, and `onceEvent` suppresses duplicate catch flashes.

The UI consumes button presses first. The remaining pointer events go through `viewAt` for seat zero and the displayed view's asynchronous pick. The input hook checks the current timeline, scene, live entity and catch count before recording a stone number. A newer command supersedes a pending pick. A miss, an unavailable device or a stale result contributes no command. Keyboard and HUD controls use the same one-step input. Replay takes over input sampling until the player is disposed.

To save a played round, open the development URL with `?debug`, play, and call `engine.saveRecording()` in the browser console. Use the path of the downloaded file in the replay command.

```sh
bun run takten replay /tmp/hunt.replay examples/spatial --json
bun run takten run examples/spatial --seed 42 --steps 150 --synctest 12
bun run takten check examples/spatial
bun test examples/spatial
```

## Build and capture

The Web build uses the Pixi renderer with 3D enabled. The headless renderer exposes imported model metadata. The native desktop build selects `src/renderer.native.ts` and runs the same rules with numbered 2D controls. Its two PNGs provide the backdrop and the firefly icon.

The WeChat and Douyin developer tools ran the 3D build with the animated fox, live portrait, stone picking, numbered buttons and restart. The HUD respects the safe area and host menu while the numbers stay aligned with the 3D camera. Physical-device performance remains unmeasured.

```sh
bun run takten build examples/spatial --target web
bun run takten build examples/spatial --target wechat
bun run takten build examples/spatial --target douyin
bun run takten build examples/spatial --target native
bun run takten screenshot examples/spatial --size 1280x720 --seed 42 --script examples/spatial/scripts/hunt.ts --out-dir /tmp/foxfire
bun run takten screenshot examples/spatial --size 1920x800 --step 68 --out /tmp/foxfire-wide.png
```

The scripted capture uses a physical stone tap at **1280 × 720**, follows the projected buttons to victory, then presses **Play again**. It saves the opening, first catch, win and restarted round.

The following budget covers the default WebKit audit at 1280 × 720 with a device pixel ratio of 2. Steps 121 and 125 refresh the portrait. The other six frames reuse its texture. All eight retain the directional shadow map, both camera targets and the environment filter's source and prefiltered cube maps. Resolution and quality affect the byte estimate.

```sh
bun run takten audit render --project examples/spatial --source disk --steps 120 --frames 8 --seed 1 --rendered --max-draws 30 --max-target-bytes 102300656 --max-over16-fallbacks 0
```

## Art

The [Khronos Fox](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/6927e3f720516e33929f0361d564a2c075f4b3d2/Models/Fox) comes from the [pinned binary](https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/6927e3f720516e33929f0361d564a2c075f4b3d2/Models/Fox/glTF-Binary/Fox.glb). PixelMannen contributed the model under CC0. The rig and animations by tomkranis and the glTF conversion by @AsoboStudio and @scurest use CC BY 4.0. [Fox credits and license links](licenses/Fox.txt) ship through `licenses.assets` in `takten.json`.

The original GLB has SHA-256 `d97044e701822bac5a62696459b27d7b375aada5de8574ed4362edbba94771f7`. The `@takten/media/models` importer prepares the runtime files. The dusk and firefly textures were made for this example and share the repository's Apache-2.0 license.
