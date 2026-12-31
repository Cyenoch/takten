# Terrain, relief and foliage verification

On 31 December 2026 the macOS WebKit pixel runner passed 83 checks on WebGL2 and 83 on WebGPU in the integration checkout. These are focused runs with local changes. The runner publishes fixture assets through the web asset service, compiles the managed spatial shaders and opens the test app with `buildApp`. The relief fixture also supplies known checker, ramp and height texels for analytical controls.

| Pixel group         | WebGL2 | WebGPU | Observed behavior                                                              |
| ------------------- | -----: | -----: | ------------------------------------------------------------------------------ |
| `spatial-layers`    |    8/8 |    8/8 | Independent array mips, wrap, channel integrity, replacement and release       |
| `spatial-srgba`     |  16/16 |  16/16 | Straight alpha, addressing, filtering, shared storage and recovery             |
| `spatial-ground`    |  18/18 |  18/18 | Weather, paint, material arrays, cliffs, contact and target cost               |
| `spatial-relief`    |  17/17 |  17/17 | Repetition, minification, detail fade, parallax rays and directional occlusion |
| `spatial-landscape` |  24/24 |  24/24 | Prepared materials, level selection, wind, shadows, recovery and picking       |

## Measurements

- **Managed inputs (0.1–0.3).** The four 4 × 4 RGBA8 pages used 336 bytes including 80 mip bytes. A straight map shared by a material and its shader views added 44 bytes with linear filtering or 32 with nearest filtering. The same RGB survived alpha values 0, 9 and 255. Repeat, mirror, clamp and UV offsets used the same allocation. Both groups verified oversized reload rejection, successful replacement, device recovery and zero remaining texture and mip bytes after the last release.
- **Terrain (0.2, 1.1).** A 256 × 192 survey retained the two painted regions under relief and snow at near, distant and oblique angles. The dry views differed across backends in 28, 15 and 29 channel values respectively, by at most 1/255. Paired arrays supplied linear albedo and height alongside tangent XY, roughness and AO. High quality selected eight reference stripes, medium and low selected four and resolved empty weights to the first page. Raised stones and recessed mortar matched separate reference colors. All six signed axis tests preserved outward lighting and the positive tangent slope. These controls matched across backends. The hex-tiled vertical cliff differed in two channel values by 1/255.
- **Prop contact (1.2).** At pixel (128, 129), setting `terrainBlendRange` from 0 to 0.35 m changed RGB from (0, 0, 0) to the ground's (158, 37, 37). The upper face stayed at (28, 46, 165). Both captures matched across backends. The terrain-only pass added one draw and 589,824 bytes (256 × 192 × 12), stayed within the fixture's 16-sampler limit and returned to zero surface target bytes when disabled.
- **Tiling and parallax (2.1–2.2).** The mean absolute red-channel difference after a 64-pixel shift rose from 0 to 16.89/255. At 80° all 32,768 checker samples read 188 on both devices. The micro-detail control faded over camera distances of 3, 6 and 9 m. At 0°, 45°, 80° and 89.9° each quality tier agreed with its analytical UV control within 2/255 per channel, including zero displacement on low. The directional shadow reduced the sampled recess from 185 to 0 and left the raised top at 185.
- **Foliage (3.1–3.3).** Seed 430 produced byte-identical Float32 affine transforms for the whole area and the same regions generated south first then reassembled in spatial order. At rows 48, 64 and 80 the moving blade and its shadow were 63, 63 and 64 pixels apart on both backends, within one pixel of the 45° projection. Moving the actor from x = 1.9 to 7 m let the tip retreat strictly at weather times 2, 2.08, 2.2, 2.45 and 4 seconds, from x = 241 to its resting x = 223. The recovered image matched the still frame byte for byte. The held target still picked the bent plant at (235, 48) while the live target missed. A separate field test covered camera motion, independent seats and timeline restoration.

The comparison used decoded RGBA8 values from 46 pairs of captures. Of these, 36 were identical and seven differed by at most 1/255. In the remaining three, the combined PBR relief frame had 111 of 32,768 pixels with a channel difference above 2/255. Calm and windy shadow frames had 139 and 109 such pixels out of 65,536 each. Maximum channel differences were 72, 60 and 76 respectively. The combined control checks lit and shaded coverage. The shadow controls check projected edges.

## Authoring and scope

The authoring, foliage and procgen suites passed 48 tests across three files. Scene parsing and serialization kept v8 surface UVs and v9 detail settings through the v10 migration. `component.set` and `asset.rename` exercised range and asset validation, and `buildScene` resolved the renamed height and weight maps. The generated field references cover `TerrainSurface3D` v2 and the v9 surface fields retained in `Surface3D` v10. A focused type check covered 28 files.

These measurements cover the two browser paths. The integration owner runs the workspace checks separately, as recorded in [tasks.md](tasks.md).

## Review regression checks on 31 December 2026

WebKit passed 70 checks per backend after the fix. The focused runs covered `spatial-ground` (28), `spatial-srgba` (16), `spatial-relief` (18) and `spatial-layers` (8).

- **Linear splat weights.** Before the fix, both backends rendered the two banks as (155, 239, 239) and (239, 155, 239) for equal-height layers, a blend width of 0.25 and equal RGB and alpha weights of 128. With linear RGBA8 storage, the red/alpha, green/alpha and blue/alpha pairs in both banks matched the independently lit gray reference (203, 203, 203) at x = 32, 96 and 160 on row 96. A 32 × 32 checker with alternating red values of 64 and 192 and constant alpha 128 matched the same reference at 16 × 16 pixels. Blue 128 with alpha zero selected the blue page (58, 58, 230). The same image as ordinary paint retained (0, 0, 128).
- **Storage and release.** The color and weight uses of the same straight 8 × 8 image released 680 bytes together, including 168 mip bytes. Both backends produced byte-identical decoded images for `splat-color`, `splat-half-1`, `splat-half-2`, `splat-zero-alpha` and `splat-weight-mip`.
- **Runtime bounds.** Both backends previously accepted direct ECS edits setting `TerrainSurface3D.blendWidth` to 0 and `Surface3D.terrainBlendRange` to −1. Preparation now reports the entity, component and field for each invalid edit. Restoring valid values prepared and drew the raised stone and recessed mortar on the same device. Scene synchronization rejected 24 invalid edits before the textures loaded and accepted the authored lower bound of 0.000001 after f32 conversion.
- **Authoring and publication.** The scene and authoring suites passed 115 tests. The material image build test passed 20 assertions covering RGBA8 format checks, atlas exclusion, byte preservation in development and compressed release output, and memory estimates. Generated references for both components matched the authoring definitions.

## Reproduction

Run from the repository root in Fish on macOS with WebGPU available. The output folders retain the PNG pairs for comparison.

```fish
bun test packages/backends/render-pixi/src/three/scene.test.ts
bun test packages/tools/build/src/build.test.ts -t 'material textures stay byte-exact'
bun test packages/features/graphics3d/src/authoring.test.ts packages/features/graphics3d/src/foliage.test.ts packages/features/procgen/src/procgen.test.ts
for group in spatial-layers spatial-srgba spatial-ground spatial-relief spatial-landscape
    bun packages/backends/render-pixi/pixels/run.ts $group --out .scratch/terrain-detail/gl
    bun packages/backends/render-pixi/pixels/run.ts $group --webgpu --out .scratch/terrain-detail/gpu
end
```
