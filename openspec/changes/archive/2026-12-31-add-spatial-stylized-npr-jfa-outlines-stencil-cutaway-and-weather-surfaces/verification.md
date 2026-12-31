# Stylized rendering verification

The integration checkout ran the production pixel entry point on December 31, 2026 with Bun 1.5.0 and Three 0.188.0. Each cell counts passing checks on that browser and backend.

| Pixel group                               | WebKit WebGL2 | WebKit WebGPU | Chrome WebGL2 |
| ----------------------------------------- | ------------: | ------------: | ------------: |
| `spatial-stylized-stencil` including MSAA |         18/18 |         18/18 |         18/18 |
| `spatial-stylized-ink`                    |           3/3 |           3/3 |           3/3 |
| `spatial-stylized-toon`                   |           7/7 |           7/7 |           7/7 |
| `spatial-stylized-weather`                |         11/11 |         11/11 |         11/11 |
| `spatial-stylized-layers`                 |           5/5 |           5/5 |           5/5 |
| `spatial-shores`                          |           6/6 |           6/6 |           6/6 |
| `spatial-indoor`                          |         28/28 |         28/28 |             — |
| `spatial-ground`                          |         18/18 |         18/18 |             — |
| `spatial-planar`                          |         18/18 |         16/16 |             — |
| `spatial-scattering`                      |         26/26 |         26/26 |             — |

## Reproduction

Run from the repository root. The trailing hyphen selects all five stylized groups. Substitute the other group names to run the associated regressions.

```sh
bun packages/backends/render-pixi/pixels/run.ts spatial-stylized- --out .scratch/npr/gl
bun packages/backends/render-pixi/pixels/run.ts spatial-stylized- --webgpu --out .scratch/npr/gpu
bun packages/backends/render-pixi/pixels/run.ts spatial-stylized- --chrome --out .scratch/npr/chrome
```

## Observations

- Seventeen independently positioned openings crossed the four-bit stencil reference limit. Reversing their order preserved every pixel. The frame diagnostics confirmed one and four samples per pixel with the stencil active. The displayed picker hit the actor through the opening and the wall outside it. A second test read the depth of the exposed bed and the remaining foreground through the same view's depth snapshot.
- Two hidden limbs tinted a red wall blue once at half opacity, yielding sRGB (188, 0, 188). The visible limb kept its green color. A toon receiver with separable scattering retained its shadow tint alongside a cutaway, an X-ray actor, transparent holes and a weighted transparency request. The test checks the weighted allocation against device capabilities.
- A 192 × 128 ink view added exactly 196,608 bytes for shared depth and normal data. Zero opacity returned the allocation and pixels to baseline. A tilted floor had zero dark specks in the sampled region outside the standing panel.
- Three procedural diffuse bands, a horizontal color ramp, a Fresnel rim and a shifted tangent highlight rendered on the same material path. Directional cascades preserved the cool shadow tint. A 17-light test verified an active cluster mask and compared the marked and bare parts of a panel against direct lighting under ACES. A bright band seeded bloom outside its geometry.
- Damp and wet porous tiles matched independently authored color and roughness references. A polished tile and the closed room retained their dry appearance. Metal retained its direct reflection. At normal incidence the wet dielectric's highlight increased by over 50 channel units while the protected tile stayed matte. Snow followed world-up slope thresholds, per-material masks, physical shelter and the falloff from an exterior opening. Rain rings advanced with game time, held still on pause and cleared when rain stopped. Reordering two cameras preserved their independent snow colors.
- A full-resolution RGBA comparison against WebKit WebGL2 found identical pixels across all 18 stencil and four ink images. The five combined-material and nine shore images differed by at most one channel unit. The toon and weather images showed localized differences along shadow filters, curved edges, room coverage boundaries and moving specular highlights. On WebKit WebGPU, 379 of 491,520 toon pixels and 1,187 of 972,800 weather pixels differed by more than two channel units. The corresponding Chrome WebGL2 counts were 25 and 6,797.

## Integration scope

The focused authoring, command, scene, visibility, depth, picking, indoor, probe and weather suites passed 171 tests with 2,602 assertions. Six ranged model and material tests passed another 120 assertions. Five planar tests passed 99 assertions. The targeted type check covered 49 files directly and 1,473 files with dependencies at the time of the run. The change passed strict OpenSpec validation and the affected files passed lint with warnings denied.

The integration owner generated the component reference, including `Surface3D` version 10. Repository-wide checks and acceptance belong to task 3.2. The pixel evidence covers desktop browser renderers. Native rendering received the material-kind contract update only. Chrome WebGPU, mobile devices and mini-game hosts were outside these runs.
