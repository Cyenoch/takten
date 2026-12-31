# Planar reflections, water optics and ripple verification

Tested on December 31, 2026 on an Apple M5 Pro running Darwin 27.2.0 arm64, Bun 1.5.0 and Three 0.188.0. The engine fixtures exercise normal app startup, live ECS edits, presentation, screenshots, diagnostics and graphics device recovery. The numeric tests also read back the production vertex evaluator and ripple pass directly on each graphics API.

## Original acceptance runs

| Pixel group       | WebKit WebGL2 | WebKit WebGPU | Chrome WebGL2 |
| ----------------- | ------------: | ------------: | ------------: |
| `spatial-planar`  |         18/18 |         16/16 |         18/18 |
| `spatial-water`   |         44/44 |         44/44 |         44/44 |
| `spatial-ripples` |         18/18 |         18/18 |         18/18 |

Run each suite from the repository root on macOS with Fish.

```fish
for suite in spatial-planar spatial-water spatial-ripples
    bun packages/backends/render-pixi/pixels/run.ts $suite --out .scratch/spatial-water/webkit-gl/$suite
    bun packages/backends/render-pixi/pixels/run.ts $suite --webgpu --out .scratch/spatial-water/webkit-gpu/$suite
    bun packages/backends/render-pixi/pixels/run.ts $suite --chrome --out .scratch/spatial-water/chrome-gl/$suite
end
```

## Planar cameras

> 1.1 Define `PlanarReflection3D` in `packages/features/graphics3d/src/components.ts` and implement mirrored camera + Lengyel oblique near-plane projection math for both standard-Z and reversed-Z projections in `packages/backends/render-pixi/src/three/` with recursion prevention, inverted-winding safety, and `PhysicalResourceLedger` tracking.

The projection tests covered asymmetric perspective and orthographic lenses with standard and reversed depth on both APIs. The reflected basis retained determinant +1. Points 1 mm to either side of the plane landed on opposite sides of the clipping boundary. A coplanar eye and an unreachable plane both declined capture. The mirrored X coordinate also matched the projected reference with an asymmetric camera crop.

> 1.2 Add WebGL2/WebGPU pixel tests verifying behind-plane geometry is clipped cleanly, overhead geometry reflects accurately, and facing mirrors never recurse infinitely.

All three engine runs reported reversed Z. Single-sided red and blue panels behind the eye appeared on the correct sides of the mirror. A nearer green card behind the reflector contributed zero green to the sampled panels and center. The two WebGL2 runs additionally read a standard-Z framebuffer through perspective and orthographic cameras, each returning red 255 and green 0. Facing reflectors used two slots on high, one higher-priority slot on medium and zero on low. The tests also exercised layer masks, distance limits, mip blur, ceiling panels and held output.

## Wave and surface checks

> 2.1 Implement the shared deterministic Gerstner wave height/normal evaluator in `packages/math` (using `@takten/math` trig) and define `Water3D` + `WaterDisturber3D` in `packages/features/graphics3d/src/components.ts`; regenerate docs (`bun run docs`).

Scene round trips preserved named layers, texture references, colors and contact settings. The generated component pages for all three components and their entries in `docs/llms.txt` were checked after the integration documentation run. The CPU tests covered the horizontal orbit, derivative normals and the 0.9 combined steepness limit. For each band count from zero through four, the GPU test evaluated five space-time samples, including 86,400.375 seconds. Every repeated RGBA32F readback matched exactly. Absolute elevation error stayed below 0.000002 m and each normal component error stayed below 0.00001 on all three runs.

> 2.2 Implement `Water3D` shaders (`precision highp float;`) across WebGL2 and WebGPU with Gerstner displacement, foreground-rejected screen-space refraction over the opaque mip pyramid, Beer-Lambert depth absorption, depth-reconstructed underwater caustics, shoreline foam, and Schlick Fresnel reflection compositing.

- At 160 × 96, both projections at 1× and 4× MSAA used one opaque copy with 184,320 bytes of color and depth and a shared color pyramid. The full water variant reported 13 fragment bindings. The two scrolling normal maps shifted the submerged green marker. The front red card stayed in place. With turbidity set to 2, the marker blurred and the count of nonzero red pixels outside the foreground guard columns 73–86 was zero in all 96 rows.
- With a white bed 2 m down and absorption coefficients of 1, 0.5 and 0.25 per meter, the displayed color matched `[102, 162, 203]` within two 8-bit steps per channel. At normal incidence a red ceiling matched `[39, 0, 0]` for 2% reflectance. A clear depth sample matched `[39, 84, 118]` with deep scattering. Changing refraction from 0 to 0.25 at a grazing angle preserved the flat mirror sample and rejected the wall above the water.
- On a sloped bed the near-bank red component increased by more than 30 steps with foam. After 19 simulation steps the shallow caustic change exceeded three times the deep change. In both one-map and four-cascade shadow tests the shaded region's red sum matched the caustics-off baseline exactly, and the lit region matched the unshadowed result.
- A planar capture took precedence over SSR. Distance rejection exposed SSR, a local EXR probe, a global HDR panorama and a linked physical sky in the corresponding scenes. Glass, water, SSR and SSIL used one opaque copy and one filtered color pyramid. Enabling occlusion culling preserved the image. WebGPU used twice the nearest-only Hi-Z bytes for the combined nearest and farthest channels.

## Ripple stability and ownership

> 2.3 Implement the camera-centered snapped `256x256` `RG16F` CFL-clamped 2D wave-equation ripple ping-pong pass driven by `WaterDisturber3D` entities.

The field follows the camera in 1/16 m increments over a 16 m square. At 1/60 s per step the propagation coefficient was clamped to 0.24 with damping 0.975. Twenty overlapping moving entities exercised two impulse batches for 1,000 frames. The test read both channels of every texel on every frame, totaling 131,072,000 values per run. All were finite within [−1, 1]. The observed peak reached 1 and exceeded 0.5 on more than 990 frames. A shift of (+13, −19) texels preserved both time slices exactly and zeroed all newly exposed cells.

The live app rejected masked and elevated contacts. A visible contact produced crest foam, bent a reflected red ceiling edge on medium quality with foam disabled and displaced a submerged marker on high. The wake expanded beyond the contact and damped below one tenth of the measured distortion after exit. A zero-time frame and screenshot preserved the field. Restoring the world reproduced the initial splash.

`Render.traceResources` and per-camera `targetBytes` reported the following allocations.

| Owner                  |            Screen |     Named output | Named output after resize |
| ---------------------- | ----------------: | ---------------: | ------------------------: |
| `spatial.view.planar`  | 64 × 48, 36,864 B | 32 × 24, 9,216 B |         43 × 29, 14,964 B |
| `spatial.view.ripples` |         524,288 B |        524,288 B |                 524,288 B |

Each mirror used RGBA16F color plus four bytes of depth per pixel. Each ripple field used two 256 × 256 RG16F images at 262,144 bytes apiece. Holding a named camera created zero additional allocations. Changing its output from 64 × 48 to 86 × 58 replaced one mirror slot. Changing the ripple camera from 72 × 40 to 89 × 53 replaced two images and retained two. Device loss retired every previous ID. The first recovered frame restored the reflected panels and the splash. Low quality and disabling the respective feature returned tracked storage to zero on refreshed views. WebKit WebGPU reported native `planarReflection` and `waterRipples` stage intervals. Both WebGL2 hosts reported unavailable timestamps.

## Integration and coverage

> 2.4 Add cross-backend tests verifying CPU/GPU Gerstner elevation parity, zero foreground smear into water refraction, bounded ripple stability over 1000 frames, and `bun run check` + `bun run test` passing.

```fish
bun test packages/backends/render-pixi/src/three packages/backends/render-pixi/src/{diagnostics,renderGraph}.test.ts packages/features/graphics3d/src packages/math/src/waves.test.ts packages/commands/src/presets.test.ts --only-failures
openspec validate add-spatial-water-planar-reflections-caustics-and-ripples --strict --no-interactive
```

The targeted run passed 409 tests across 40 files with 6,279 assertions, including 10 dedicated projection, authoring and wave tests with 129 assertions. The 41-file type and lint checks, 22-file formatting check, scoped whitespace check and strict change validation passed. Additional WebKit runs passed on both backends for `spatial-reflections` (28 each), `spatial-ssil` (22 each), `spatial-shores` (4 each), `spatial-reflection-probes` (13 each), `spatial-hiz` (31 each), `spatial-depth` (88 WebGL2, 36 WebGPU) and `spatial-transparency` (51 each). The final WebGL2 transparency run included the second glass model preparation and recovery after the offscreen composite binding fix.

Each pairwise capture comparison covered 11 matching PNGs and 180,866 pixels, including backgrounds. Alpha matched throughout. Between WebKit WebGL2 and WebGPU seven pairs matched exactly. The two coast images differed by at most one RGB step. On the SSR and wave images 108 and 388 pixels respectively differed by more than two steps, with maximum differences of 83 and 141. Between WebKit and Chrome WebGL2 both mirror images matched exactly. A total of 223 pixels differed by more than two steps, with a peak difference of 196 on the displaced marker edge in the wake image. These are full-frame measurements in addition to the per-scenario checks above.

Chrome WebGPU lacked a hardware adapter on this host. Physical mobile GPUs, official mini-game tools and standalone native clients were outside this run. Repository-wide `bun run check` and `bun run test` belong to the integration run for task 2.4.

## Review regressions on December 31, 2026

| Pixel group       | WebKit WebGL2 | WebKit WebGPU | Chrome WebGL2 |
| ----------------- | ------------: | ------------: | ------------: |
| `spatial-planar`  |         20/20 |         18/18 |         20/20 |
| `spatial-ground`  |         26/26 |         26/26 |         26/26 |
| `spatial-ripples` |         25/25 |         25/25 |         25/25 |
| `spatial-water`   |         44/44 |         44/44 |         44/44 |

```fish
for suite in spatial-planar spatial-ground spatial-ripples spatial-water
    bun packages/backends/render-pixi/pixels/run.ts $suite
    bun packages/backends/render-pixi/pixels/run.ts $suite --webgpu
    bun packages/backends/render-pixi/pixels/run.ts $suite --chrome
end
openspec validate system-3d-rendering --strict --no-interactive
openspec validate system-rendering-shaders --strict --no-interactive
```

### Contacts across Worlds and long pauses

Two `WaterDisturber3D` entities shared ID 65538, one in each World. One touched the left side of the lake and one touched the right. Before the fix, WebKit WebGL2 sampled red values of (0, 220) on presentation water and (222, 0) on game water. After the fix all three hosts measured (211, 220) and (222, 224) respectively. Restoring the other World at its current tick regenerated both visible splashes.

The original WebKit WebGL2 reproduction skipped 1,201 simulation ticks and submitted 1,210 draws in 1,205 passes on resume. The solver now discards old heights when the damping envelope falls below 1/512 at 493 ticks. It retains contact positions so stationary actors stay quiet. The 450-step decay check still advances the wave equation. A 1,200-tick pause returned both contact pixels to zero. Initial and resumed views each submitted 10 draws in 5 passes on WebGL2 and 10 draws in 10 passes on WebGPU. The independently held 72 × 40 output required 11 draws in 6 passes on WebGL2 and 11 draws in 11 passes on WebGPU both before and after the same gap. Moving the actor produced a new splash at its current position. The original 1,000-frame, 20-actor full-field checks also passed.

### Mirror storage and terrain contact costs

Before the fix, switching a named camera from 1× to 4× and back to 1× with a stencil silhouette replaced mirror ID 46 with 53 and then 64 on WebKit WebGL2. Each reflection now has its own single-sample target independent of the main framebuffer. The two original mirror IDs survived both switches. The named camera's linear red panel read [1, 0, 0] at (29, 19) and the main image retained both colored panels. Activating the silhouette replaced one linear attachment per camera. Returning the named view to 1× replaced only its linear attachment. The tested hosts supported 4× stencil. Hardware with fewer stencil samples than depth-only samples remains untested.

With a painted `TerrainSurface3D` and a prop using `terrainBlendRange = 0.35` m, the original WebKit WebGL2 run recorded four terrain allocation events in frame one and four more in frame two. Each slot now owns its terrain inputs. `spatial.view.terrainContact` counts normal plus depth at eight bytes per pixel and `spatial.view.terrainContact.albedo` counts four additional bytes per pixel. The four live IDs persisted on repeat with zero creates and zero releases. Reducing the mirror from 128 × 96 to 64 × 48 replaced exactly two terrain IDs. The 256 × 192 camera retained both of its IDs, totaling 589,824 bytes. Disabling blending, restoring it, removing the mirror and finally disabling the remaining reader balanced all ten terrain creates with ten releases.

| 256 × 192 camera | Contact bytes | Mirror bytes | View depth bytes | WebGL2 intermediate bytes | WebGPU intermediate bytes | Draws | Passes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Half-size mirror, first and repeat | 737,280 | 147,456 | 491,520 | 1,671,168 | 1,867,776 | 9 | 6 |
| Quarter-size mirror | 626,688 | 36,864 | 417,792 | 1,449,984 | 1,646,592 | 9 | 6 |
| Quarter-size mirror, blending off | 0 | 36,864 | 208,896 | 823,296 | 1,019,904 | 7 | 4 |
| Main camera blending alone | 589,824 | 0 | 393,216 | 1,376,256 | 1,572,864 | 6 | 4 |
| Both features off | 0 | 0 | 196,608 | 786,432 | 983,040 | 5 | 3 |

Both WebGL2 hosts agreed. Depth is included in the intermediate totals. The per-camera `targetBytes.surface` figure matched the sum of live terrain contact bytes in this fixture. At quarter resolution, turning off blending reduced both scene residency and camera intermediates by 626,688 bytes and saved two draws and two passes.

The targeted Bun command above passed 423 tests in 40 files with 6,440 assertions. Both canonical specs passed strict validation. Additional WebKit runs passed `spatial-device` (122 WebGL2 and 120 WebGPU), `spatial-scattering` (28 each), `spatial-stylized-stencil-msaa` (13 each), `spatial-transparency` (51 each) and `spatial-reflection-probes` (19 each).
