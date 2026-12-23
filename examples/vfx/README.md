# Glass Guardian

Run from the Takten workspace.

```fish
bun run takten dev examples/vfx
bun run takten editor examples/vfx
bun test examples/vfx/src/duel.test.ts
bun run takten run examples/vfx --steps 120 --synctest 30 --seed 42
bun run takten screenshot examples/vfx/scripts/strike.ts examples/vfx --size 1280x720 --seed 42 --out-dir examples/vfx/dist/captures
bun run takten screenshot examples/vfx/scripts/actions.ts examples/vfx --size 1280x720 --seed 42 --out-dir examples/vfx/dist/captures
```

## Play the encounter

In editor Play, click the game canvas to give it keyboard focus. Tap the moving shield six times to defeat the guardian. Drag horizontally or press A/D to orbit. Arrow keys steer the reticle and Space fires. Dodge with Shift or Dodge. R or Reset starts a new duel and clears active effects. The numbered keys and bottom buttons start a fresh scene with the selected action ready. Tap the arena or press Space to use it.

| Setup    | Action                                  | During the duel                                                                                                    |
| -------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1 Shield | Strike the sphere at the pointer        | Adjust radius with [ and ]. L, I, O and G isolate rim, refraction, caustics and curtain. C restores the composite. |
| 2 Vortex | Start or release the moving fire column | V toggles the cast. Dodge across the danger circle. Watch the embers cool after release.                           |
| 3 Blade  | Swing the sword                         | B starts a swing. X or a dodge breaks the strip immediately.                                                       |
| 4 Chain  | Arc to both moving beacons              | F fires and P removes one branch until reset.                                                                      |
| 5 Well   | Orbit debris for three seconds          | W starts the well. The reticle stays above the lens.                                                               |
| 6 Break  | Start with one hit point                | Hit the shield to detach shards from the final pose. Reset during the shock wave to interrupt it.                  |

## Author and inspect

Edit the stage in [arena.scene](scenes/arena.scene). The orthographic camera has a minimum height of six world units and pitches down by 0.31 radians. Framing expands for narrow screens and bottom safe areas.

[shield.vfx.json](assets/shield.vfx.json) binds a sustained play to a presentation entity. Its material graph combines two angular waves, view-angle rim lighting, moving noise, a scrolling glow texture and depth fade. The glass node reads the opaque background with an offset controlled by the wave and texture. [shield.ts](src/shield.ts) starts the play on the scaled clock, updates radius and layer weights through `setParameters`, and sends each impact with its simulation step and occurrence. Two local directions survive rotation and resizing for 1.5 seconds each. The workspace and game use the same material sampler.

[programs.ts](src/programs.ts) sets ember rate, lifetime, orbit, curl and smoke drag. The death channel carries cooled embers into the smoke emitter. [rules.ts](src/rules.ts) owns the hazard radius, movement and damage. The portable well emits 180 mesh fragments. On a qualified WebGPU device the well also requests 1,024 resident dust particles. Admission depends on the shared budget. Use `inspect("dust", start, count)` for actual occupancy and up to 256 rows, with one pending inspection per play. See [particle execution](../../packages/features/particles/README.md) for device and replay limits.

[defeat.vfx.json](assets/defeat.vfx.json) plays a one-second, 24-frame plume on portable devices within 15 degrees of the front view. Outside that range the live fragments and sparks remain visible. WebGPU uses the live 32³ field. The 256 × 256 samples occupy one 342,579-byte PNG page (7,548,336 bytes decoded as RGBA8, excluding texture conversion caches). The shield and shock wave always use live inputs.

The game records world-space rays and orbit increments at fixed steps. The replay test checks each step on a different viewport with effects disabled. A game seek discards transient presentation state. For effect-only inspection use `effects.preview(handle, instance)` to replay recorded anchors and inputs without sending gameplay events.

[strike.ts](scripts/strike.ts) hits the left and upper surface 27 steps apart at 60 Hz, isolates the four layers and resets. [actions.ts](scripts/actions.ts) records the other five setups, a dodge, release, interrupted swing, branch removal and restart.

## Build

[The reviewed generation](reviews/plume.vfx-bake.json) captures the isolated `plume` contribution from [the live volume](src/volumes.ts) on WebGPU at high quality, seed 42, orthographic height 6 and pitch −0.31 radians. Open `defeat.vfx.json` in **Inspect**, set seed 42 and pause at 0.5 seconds. Choose **Baked layer** for the portable WebGL2 frame, then **Live source** for the same view on WebGPU. [Playback](src/plume.ts) places the center pivot at the hit origin. The straight-alpha sRGB samples span 0 through 23/24 seconds. Steps 1 through 60 select `floor((step - 1) × 24 / 60)`. Once all frames have drawn, the spatial renderer can cache another 1,572,864 linear pixels (6,291,456 bytes for RGBA8 or 12,582,912 for RGBA16F).

```fish
bun run takten build examples/vfx --target web
bun run takten build examples/vfx --target wechat
bun run takten build examples/vfx --target douyin
```

The web build requests WebGPU with WebGL2 fallback. Mini-game builds use WebGL2. Use a development AppID in the host IDE for local simulator runs.

## Measure a replay

Run one backend at a time. The [encounter fixture](../../packages/backends/render-pixi/pixels/encounterPerf.ts) saves full-resolution images, recorded inputs, timing samples, diagnostics and the headless reference in the output directory.

```fish
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-encounter --perf --out examples/vfx/dist/evidence/webkit-gl
bun packages/backends/render-pixi/pixels/run.ts spatial-perf-encounter --perf --webgpu --out examples/vfx/dist/evidence/webkit-gpu
```

On macOS these commands use WebKit. For hardware Chrome, Bun 1.5.0 adds `--disable-gpu` by default. The following temporary launcher removes that flag. Check `diagnostic.renderer` in each row of `encounter.json` to identify the adapter.

```fish
set guardian_chrome (mktemp -t guardian-chrome)
printf '%s\n' '#!/bin/zsh' 'exec "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" "${@:#--disable-gpu}"' > $guardian_chrome
chmod 700 $guardian_chrome
env BUN_CHROME_PATH=$guardian_chrome bun packages/backends/render-pixi/pixels/run.ts spatial-perf-encounter --perf --chrome --out examples/vfx/dist/evidence/metal-gl
env BUN_CHROME_PATH=$guardian_chrome bun packages/backends/render-pixi/pixels/run.ts spatial-perf-encounter --perf --chrome --webgpu --out examples/vfx/dist/evidence/metal-gpu
rm $guardian_chrome
```

Each run takes an idle baseline and two alternating pairs of effects-off and effects-on measurements. Each group warms up for 120 callbacks and measures the next 600 at 1280 × 720. Each callback advances one fixed step. Read `frameMs` for host cadence and `cpuSubmissionMs` for CPU time. The separate 60-step diagnostic records synchronization, WebGL2 elapsed queries or WebGPU render-pass timestamps where available. WebGPU compute time falls outside the render-pass timestamps. A separate replay compares 720 encounter steps and 280 isolated action steps against headless execution.
