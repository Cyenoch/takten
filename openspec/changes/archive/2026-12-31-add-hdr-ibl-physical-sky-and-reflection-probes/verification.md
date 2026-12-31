# HDR panoramas, physical sky and reflection probe verification

Verified on December 31, 2026 with an Apple M5 Pro, Darwin 27.2.0 arm64, Bun 1.5.0 and Three 0.188.0. The spatial fixtures use the presentation world, the published asset manifest and the renderer's linear pixel diagnostics.

## Rendered frames

| Pixel suite                 | WebKit WebGL2 | WebKit WebGPU | Chrome WebGL2 | WebKit frame pairs | Identical pairs |
| --------------------------- | ------------: | ------------: | ------------: | -----------------: | --------------: |
| `spatial-environment`       |         10/10 |         10/10 |         10/10 |      6 at 128 × 64 |               6 |
| `spatial-atmosphere`        |           6/6 |           6/6 |           6/6 |    16 at 320 × 180 |              13 |
| `spatial-reflection-probes` |         19/19 |         19/19 |         19/19 |     58 at 129 × 65 |              47 |

Across all 1,457,082 corresponding pixels, the maximum absolute RGB channel difference was one 8-bit step. Alpha matched exactly. The comparison used the full RGBA images with matching file names and dimensions, including the background. The fixtures also sample linear radiance before display conversion.

Reproduce each row from the repository root on macOS with Fish.

```fish
for suite in spatial-environment spatial-atmosphere spatial-reflection-probes
    bun packages/backends/render-pixi/pixels/run.ts $suite --out .scratch/hdr-ibl/gl
    bun packages/backends/render-pixi/pixels/run.ts $suite --webgpu --out .scratch/hdr-ibl/gpu
    bun packages/backends/render-pixi/pixels/run.ts $suite --chrome
end
```

- The RGBE and EXR metal highlights exceeded 3.5 in linear light. The RGBE highlight exceeded 3.5 times the clamped white reference. Rotating a linked panorama by half a turn changed both the visible wall and the reflected wall. Two intensity factors of 0.5 produced 0.25 within 0.015.
- Noon, evening, sunset at ±0.05° and twilight at −6° yielded finite, nonnegative radiance. Repeating the noon frame gave an identical sample. A 0.4° movement held the filtered reflection with a 1° refresh threshold. Twilight changed it. The aerial volume added in-scattering to opaque and blended surfaces and attenuated additive emission.
- Closed rooms retained local diffuse and specular lighting. The fixtures exercised a 0.5 m blend band, overlapping probes, axis-aligned rays, rotated and scaled boxes, instanced receivers, multiple cameras, clearcoat, ambient occlusion and device recovery. Directional L1 and L2 test patterns matched analytic irradiance within 0.035 per channel.

## Probe geometry and blend margins

Both WebKit backends reproduced the scale error with a tilted plane reflecting along `(4, 0, 1)`. The control room had half extents `(4, 1, 1)`. A unit box stretched fourfold along X describes the same room. The corrected capture uses orthogonal axes with the sampled handedness. The full inverse transform determines coverage and local blend distance. Projection intersects a unit box and evaluates the hit direction in capture metres.

| Sample                                                       | Display RGB before | Display RGB after |
| ------------------------------------------------------------ | ------------------ | ----------------- |
| Stretched box centre, directional box and ellipsoid          | 145, 139, 124      | 132, 90, 124      |
| Stretched box with the receiver 3 m left of centre           | 152, 173, 124      | 145, 139, 124     |
| Diffuse normal parallel to `(1, 0, 1)`                       | 129, 116, 124      | 139, 128, 124     |
| Same normal with the capture's Z axis mirrored               | 118, 116, 124      | 106, 128, 124     |
| Box boundary with a negative, NaN or infinite runtime margin | 231, 170, 124      | 124, 170, 231     |

The two specular samples matched the control room within 0.015 per linear channel. Scaling Z by 2¹⁸ and reducing its local half extent by the same factor preserved the off-centre hit. A rotated, mirrored box produced `(95, 139, 124)` on both the metal and the planar fallback. A rotated child under a stretched parent kept the sampled forward axis and clipped outside the sheared wall.

With an X scale of −0.5, a margin of 0.5 local metres covered eight pixels at 32 pixels per world metre. Box and ellipsoid samples halfway through the fade matched the unscaled reference. Invalid margins written directly to the ECS used the zero-width hard edge. One pixel outside, the exterior remained visible.

## GPU ownership and fallback

The `spatial-device` suite passed 122/122 checks on WebKit WebGL2 and 120/120 on WebKit WebGPU. It checks reuse, refresh, independent material samplers, source replacement, unloading and disposal. The allocation ledger matched every creation with one release in the combined panorama, probe and atmosphere fixture.

| Allocation                                                | Measured bytes |
| --------------------------------------------------------- | -------------: |
| Two 8 × 4 RGBA16F source images                           |            512 |
| One 256-pixel filtered cube through the 8-pixel mip       |      4,193,280 |
| Shared filtering scratch cube                             |      4,194,288 |
| Nine RGBA16F irradiance coefficients                      |             72 |
| Transmittance, multiple scattering, sky view and panorama |      1,353,728 |
| One 32³ RGBA16F aerial volume                             |        262,144 |
| One RGBA8 fallback cube and its signed coefficients       |   523,776 + 36 |

Displaying a panorama alone allocated zero filtered targets. Global lighting and local probes reused a filtered cube for the same source. A full frame without local readers retired probe-only storage while the source stayed loaded. Releasing the final panorama returned source and filtered storage to baseline. Straight-alpha sRGB and ASTC color panoramas shared native uploads with material sampling.

Two cameras tracking one sun shared the sky and filtered cube. A stationary frame required zero sky passes. Rotating a camera refreshed only its 32 volume slices. The device fixture explicitly selected the WebGL2 RGBA8 and volume-free capability paths on the Mac GPU and checked rendered highlights, diffuse irradiance and atmospheric attenuation.

Three r188's `examples/jsm/lights/LightProbeGenerator.js` returns an empty probe after a removal warning. The renderer uses the design's direct projection option, integrating a 64 × 32 equal-solid-angle grid into nine cosine-convolved coefficients on the GPU. Three's half-float PMREM scratch target also requires a separate RGBA8 filtering path for WebGL2 devices without half-float attachments.

## Assets and builds

- `bun test packages/tools/media/tests/environment.test.ts` passed 3/3 tests with 51 assertions. The tests cover Web, WeChat and Douyin staging, per-source budgets, invalid files and invalid regions. Runtime fixtures also checked load errors, log context and retained bytes for damaged local RGBE and EXR payloads.
- `bun test packages/tools/build/src/miniGameStart.test.ts -t 'mini game draws without browser globals'` passed 6/6 tests with 222 assertions. The split spatial builds read both local panoramas through the wx and tt file APIs in the repository's VM hosts. The two 1 × 1 images added 16 decoded bytes. The WebGL recorder observed the EXR sample `[1, 2, 4]` uploaded as `[51, 102, 204, 255]` with half-float targets disabled.
- `bun test packages/tools/build/src/build.test.ts -t 'the configured renderer selects the Three graph|spatial views ship only the selected|inspection is available headlessly'` passed 3/3 tests with 96 assertions, covering development and release graph selection, spatial feature pruning and the native client gate.
- The targeted headless, graphics authoring, presets, Three scene and particle batch suites passed 123/123 tests with 2,118 assertions.

A separate codec check used a 129 × 65 linear ramp exported with Three and re-encoded with OpenEXR 3.5.5. Uncompressed, RLE, ZIPS, ZIP, PIZ, PXR24, B44, B44A and three 16 × 16 tiled layouts (single level and both mip rounding modes) stayed within 0.001938 absolute error. DWAA and DWAB stayed within 0.008509. The loader rejected Zstandard, ripmaps and truncated tile or DWAB payloads with file context. An ImageMagick 7.1.2-39 Radiance gradient also decoded successfully.

## Interaction checks and scope

Additional WebKit runs passed for `spatial-indoor` (28/28 on each backend), `spatial-lighting-probes` (44/44 each), `spatial-srgba` (16/16 each), `spatial-contact` (21/21 WebGL2, 23/23 WebGPU), `spatial-planar` (18/18 WebGL2, 16/16 WebGPU) and `spatial-water` (44/44 each).

The probe correction also passed 147 tests with 2,497 assertions across shader precision, spatial rendering, planar reflections, visibility, scene rendering, light probes, batching, indoor lighting and component authoring.

Hardware coverage was limited to macOS. Physical mobile GPUs, dedicated low-end hardware, official mini-game developer tools and a standalone native spatial client were outside these runs. Repository-wide `bun run check` and `bun run test` belong to the integration run for task 3.3.
