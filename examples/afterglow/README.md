# Afterglow

A solar skiff passes two light gates at 0.20 s and 0.50 s. Two orthographic cameras face each other across the channel. Their views share the same planar sparks, ribbons and lit copper wheel. The two piers exchange depth order. A nearer sliding beam cuts across the planar effects. The controls stay above both views.

From the Takten repository root, run the game or open the editor.

```sh
bun run takten dev examples/afterglow
bun run takten editor --web examples/afterglow
```

The run loops every 111 simulation steps at 60 Hz. The flight clock counts steps. Once the effect reaches the end of its compiled timeline (1.65 s here), the stage holds the final pose until the next lap. Longer periods work the same way. Tap a label along the bottom or use its shortcut.

| Key   | Action                                                                                     |
| ----- | ------------------------------------------------------------------------------------------ |
| R     | Replay from zero.                                                                          |
| Space | Hold or resume the current sample.                                                         |
| Q     | Cycle low, medium and high quality at the same time.                                       |
| L     | Alternate between 36 and 1,800 requested sparks per hit.                                   |
| S     | Solo each output in turn, then restore all. Hidden copies retain their budget and history. |
| V     | Toggle the opposing camera.                                                                |
| C     | Remove or restore the second hit at the same age.                                          |
| B     | Fire 25 spatial embers from each bank. Press again to cancel the tails and repeat.         |
| M     | Swap the copper skin for the mirrored jade skin.                                           |

On Web, append `?at=0.65&tier=high&webgl2` to hold the overlap. Omit `webgl2` to request WebGPU with WebGL2 fallback. The top readout reports the active backend, tier, local time, draws and rejected copies. Add `&single`, `&correct` or `&overload` to reproduce the controls.

## Author a treatment

Open [gate.vfx.json](assets/gate.vfx.json), scrub to 0.650 s and choose **Compare quality**. Each image uses the same stage and camera poses. Compare the pass list and batch breaks. GPU time can be unavailable. Close the comparison, open **Program** and edit the composition parameters. Move the lights with `lightX`, slide the foreground occluder with `gateX`, set `lightMask` to 0 or 1 and vary the cloth cutoff with `edge`. Undo or save and reopen the asset. Enable `mirror` to inspect the second skin.

The cloth and wheel share a 192 × 192 cell layout. Each skin has a separate color atlas. Both use the same tangent-space normals and the cloth has emissive RGB and a mask in alpha. The wheel has a stronger normal and a brighter specular response. The `strike` graph combines the `hit` and `outline` graphs while preserving base coverage. The lens uses the completed texture of the corresponding spatial camera. Each hit uses the origin and elapsed time of its spark layer to drive its light and lens.

The [stage](src/gate.ts) projects the skiff plane into each upright orthographic camera at 100 planar units per metre. The wheel, lights, foreground beam and shared particles use that camera's projection. Each background and lens already contains its camera's picture, so its quad cancels the plane transform and the lens samples the projected impact in texture coordinates.

High quality uses both lenses, the masked cloth and the wheel. Medium omits the lens reads. Low also uses solid cloth. Both reduced profiles retain the two spatial targets for the background. Select a layer in **Inspect** to see the rejection reason or the resource limits for that sample.

## Repeat the measurements

```sh
bun run takten vfx-inspect examples/afterglow/sample.json examples/afterglow --source disk --json
bun run takten run examples/afterglow --steps 11100 --seed 1 --synctest 4 --json
bun run test ./examples/afterglow/tests
```

The [request](sample.json) records the approach, both impacts, the flight between them, overlap and tail. Set `target` to `webgpu` to repeat on a supported device. Put overrides in `trace.parameters`, for example `{"load":50}`, `{"second":false}` or `{"split":false}`. The report contains PNGs, active quality, renderer, device generation, per-layer admission and update counts, trail points and per-pass costs.

At 0.650 s with seed 1, expect 78 live particles and 84 trail points across the scene. Each first-hit batch has advanced 27 ticks and each second-hit batch 9, with one or both cameras. On high at 50× load, the first 1,800 sparks leave too little room for the next 1,800. Only `second-sparks` reports `capacity`. Correcting the second hit leaves 39 particles and one set of ribbons. The replay test checks all 100 corrections against a clean sample, including released budgets and confirmed world hashes.

The skiff, turbine, sunset, gate and textures were created for this project. The two spatial targets, sprites and lights belong to the presentation World. Closing the app releases them with the renderer. The fixed-step [flight](src/flight.ts) owns the lap count and tick.

## Recorded checks

On 30 December 2026, a Mac with an Apple M5 Pro running macOS 27.2.1 rendered the following samples in WebKit. The table uses the 1,100 × 640 inspection grid and seed 1. CPU values measure a single sample, including the preview update. GPU timings were unavailable.

| Backend | Tier   | Age (s) | Live particles | Trail points | Draws | Recorded passes | CPU (ms) |
| ------- | ------ | ------: | -------------: | -----------: | ----: | --------------: | -------: |
| WebGL2  | high   |    0.10 |              0 |            0 |    26 |              14 |        5 |
| WebGL2  | high   |    0.20 |             39 |           42 |    36 |              16 |        9 |
| WebGL2  | high   |    0.38 |             39 |           42 |    36 |              16 |        3 |
| WebGL2  | high   |    0.50 |             78 |           84 |    36 |              16 |        4 |
| WebGL2  | high   |    0.65 |             78 |           84 |    36 |              16 |        3 |
| WebGL2  | high   |    1.60 |              0 |            0 |    26 |              14 |        1 |
| WebGL2  | medium |    0.65 |             78 |           84 |    34 |              16 |        5 |
| WebGL2  | low    |    0.65 |             78 |           84 |    34 |              16 |        5 |
| WebGPU  | high   |    0.65 |             78 |           84 |    36 |              16 |        6 |

At overlap the two spatial targets took 6 draws each. The two planar views took 11 draws each, including 2 normal draws per view. The split-screen compositor filled each viewport once outside those recorded passes. With a single full-screen view, the fills disappeared and the count was 17. At 50× load, high quality admitted 1,806 particles under its 2,500-particle limit. Medium and low limits were 1,200 and 600.

At 0.20 s, the hull and wheel centres were at x = 229 and 871 in the two views. At 0.50 s they moved to x = 321 and 779. The [flight tests](tests/flight.test.ts) compare wheel, spark, ribbon and lens positions against the projected hull, including changes to camera order, height and position. They also advance an 11-second lap through ticks 600, 601, 660 and 672.

With both backends, the held inspection and Web release at 0.20, 0.50 and 0.65 s matched across all RGB channels in rows 96 through 863 of a 1,800 × 960 capture. The other rows contain the release controls. Losing and restoring the WebGL2 context and replacing the WebGPU device reproduced their respective full frames exactly. Both 11,100-step runs, including rollback at depth four, ended at hash `598cdd19`.

The WeChat and Douyin packages built locally. WeChat DevTools rejected the guest AppID. Device samples for both mini-game hosts remain open.
