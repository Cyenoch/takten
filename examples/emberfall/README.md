# Emberfall

A short, single-arena lantern defense game for Takten. Move to start the watch, or choose **Begin watch**. The keeper can carry one ember at a time.

1. Walk over a glowing crystal and pulse near any unlit altar. Lighting it heals one of your five flames.
2. Each lit altar repeats every pulse. Catch a moth in both your pulse and an altar's echo to deal two damage in one cast.
3. The second fire wakes the Warden. Dodge the red warning circles and fetch the last ember. Lighting the third altar breaks the blue shield.
4. Lure the Warden back to a fire, defeat it and cross the north gate. The end screen shows your time and offers another run.

## Controls

| Action                          | Keyboard and mouse          | Touch            | Gamepad                    |
| ------------------------------- | --------------------------- | ---------------- | -------------------------- |
| Move                            | WASD or arrows              | Drag on the left | Left stick                 |
| Pulse repeatedly                | Hold Space, J or left mouse | Hold the flame   | A or X                     |
| Dash with brief invulnerability | Shift, K or right mouse     | Double chevron   | B or RB                    |
| Pause                           | Esc or P                    | Pause icon       | Start                      |
| Start or retry                  | Enter or click              | Tap the button   | Confirm the focused button |

Resume with Esc or the pause menu. Sound and camera shake can be switched off there. The HUD follows the platform language (English or Chinese).

## How it works

- [The summit](scenes/summit.scene) combines a width-preserving camera, layered scenery, Y-sorted actors, lights, shadow casters, bloom and particles. The 16:10 playfield keeps the whole court visible. The browser centers it and prompts touch players to rotate to landscape.
- [The simulation](src/summit.ts) uses a Box2D character motor, buffered actions and fixed-step attack phases. [The hunt brain](src/hunt.ts) uses sight and hearing, navigation around carved rock obstacles and agent avoidance.
- [The HUD](src/ui.ts) responds to impacts with hit stop, shake, rumble and damage numbers. Individual hits deal one or two damage. The number font pins only the minus sign and these digits, with merging disabled. If damage values change, update the glyph set too.
- [The tests](src/emberfall.test.ts) play the level through input, replay the winning recording and compare state after repeated three-step rollbacks.

## Run from the repository root

```sh
bun packages/tools/cli/src/main.ts dev examples/emberfall
bun test examples/emberfall/src/emberfall.test.ts
bun packages/tools/cli/src/main.ts check examples/emberfall
bun packages/tools/cli/src/main.ts build examples/emberfall --target web
```

The Pixi smoke scenario captures the opening, two-finger controls, first altar and damage numbers. Run it at both sizes to check high-density glyph rendering and landscape framing.

```sh
bun packages/tools/cli/src/main.ts screenshot examples/emberfall --script examples/emberfall/scripts/verify.ts --size 3840x2400 --out-dir examples/emberfall/.takten
bun packages/tools/cli/src/main.ts screenshot examples/emberfall --script examples/emberfall/scripts/verify.ts --size 624x390 --out-dir examples/emberfall/.takten
```

## Art and audio

The keeper, moth, Warden, altar, ember, gate, rock and bush were cropped and alpha-trimmed from the supplied Emberfall sheet with their proportions preserved. The valley, courtyard and wordmark were made for this scene. Selected audio, effect textures and particle presets from Lampwright are included locally.
