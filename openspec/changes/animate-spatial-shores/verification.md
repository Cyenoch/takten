# Shore and receiver verification

## Rendered cases

Run the spatial-shores pixel suite from the engine root with each Web backend. It exercises a lit floor, a roof that hides the floor from rain, a projected mark, a transparent sheet and an expanding ring over a submerged bed. An unlit test surface also samples a post 0.40 m in front of it and a bed 0.30 m behind it, writing the material green channel to red. A second tint pass would suppress red. Both projections must reproduce the two signed separations within 0.02 m. The spatial-decals group also covers shared terrain materials, projector budgets, moving receivers, device recovery and multiple views.

```sh
bun packages/backends/render-pixi/pixels/run.ts spatial-shores
bun packages/backends/render-pixi/pixels/run.ts spatial-shores --webgpu
bun packages/backends/render-pixi/pixels/run.ts spatial-decals
bun packages/backends/render-pixi/pixels/run.ts spatial-decals --webgpu
bun packages/backends/render-pixi/pixels/run.ts spatial-lenses
bun packages/backends/render-pixi/pixels/run.ts spatial-lenses --webgpu
```

Both Web backends passed four shore checks, seventeen decal checks and twenty-eight material and lens checks. The native command test sends the camera weather table through `beginView`, checks the resulting data alongside decals and foliage and switches to a second, dry camera. The generated program also passed Naga validation with the consumer's shore shader.

## Local model captures

An isolated consumer fixture loaded a lake bank, a ford, a broken bridge and a lakeside trail. Each backend rendered the same 960 × 640 high-quality orthographic views. The fixture used the original uncut bed and the processed water slot, the surveyed heights and bridge boundaries, the precipitation contact sampler and a boot print. It exercised the material paths separately from the full game, scene dressing and post-processing. The native host used a hidden debug window on Metal with ABI 8.

All three backends reproduced the first lake view pixel for pixel when held and on rewind. The following counts use a summed RGB change above 10 per 8-bit pixel.

| Changed input               |  WebGL2 |  WebGPU |  Native |
| --------------------------- | ------: | ------: | ------: |
| Bank contact                |     807 |     808 |     818 |
| Ford contact                |   1,846 |   1,847 |   1,854 |
| Snow print                  |     154 |     153 |     171 |
| Wind time advanced by 0.4 s | 222,653 | 222,652 | 222,772 |
| Channel current enabled     |  59,408 |  59,411 |  59,629 |
| Sunset incident light       | 310,977 | 310,977 | 311,055 |

Across eighteen captures, mean absolute RGB error against WebGL2 peaked at 0.142 out of 255 for WebGPU and 6.847 for native. The largest native difference was the wet bank at a shallow viewing angle. In that image the left 410 columns covering water had a mean difference of 0.481. The rightmost 310 columns covering land had a mean difference of 14.21. Native lit materials appeared darker there.

Two local game builds also exercised eighteen player views per Web backend. Both traversed the lake, pier, bridge, ford and trail under changing sunlight and rain. The shared collection action filled one bottle and registered a water contact at 7 mm on each backend. The full-view RGB differences include foliage, animation and scene lighting. Their mean absolute difference ranged from 0.191 to 2.931 out of 255 across these captures.

## Per-view costs

The bank fixture timed the first resident submission including staged frames. Application setup took 131 ms, 153 ms and 712 ms respectively. Native setup included explicit material preparation. Warm figures use 80 wall-clock submission samples after 16 warm-up frames. Browser clocks resolved whole milliseconds, so a recorded zero denotes a submission within one clock tick. WebGPU device timestamps covered a separate set of 20 frames.

| Backend      | First resident submission | Warm median / p95 | Draws | Triangles | Spatial targets | Warm upload |
| ------------ | ------------------------: | ----------------: | ----: | --------: | --------------: | ----------: |
| WebGL2       |                    361 ms |          0 / 1 ms |     5 |    12,632 |    17,203,200 B |    14,544 B |
| WebGPU       |                     55 ms |          0 / 1 ms |     5 |    12,632 |    19,660,800 B |    14,816 B |
| Native debug |                   8.33 ms |    8.29 / 9.21 ms |     5 |    12,631 |    15,360,000 B |    16,896 B |

The same processed model using its imported material with camera weather released also drew five times. Its spatial targets occupied 9,854,968 B, 12,312,568 B and 15,360,000 B. The managed sheet shares the completed opaque color and depth with other transparent readers. The weather field uses 14,432 B per camera. The WebGPU device median rose from 0.221 ms to 0.468 ms and its p95 rose from 0.308 ms to 0.646 ms. WebGL2 and native reported unavailable device timestamps. Warm bank animation and rain each compiled zero new programs. These measurements describe one fixture and include other visible primitives and the output pass.

## Simulation and bake

Local integration tests exercised the public interaction paths, a water shot and footfall at a 7 mm ford, access to the four fishing landings, a covered deck above water, a hole in a bridge, terrain edits, a scene change, save restoration and repeatable scoop contacts. The staged bake preserved the editable terrain, generated 19 water planes and 22 bridge layers, and removed 17,466 static triangles and 22 primitives across the source models. A second bake and a restored-source round trip each reproduced the same 117 files byte for byte. A separate cleanup removed 228 fixed wake triangles from five objects. A full terrain rebuild reproduced all 117 files after this cleanup.
