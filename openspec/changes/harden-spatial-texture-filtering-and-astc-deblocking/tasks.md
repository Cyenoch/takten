# Tasks

## 1. Spatial mipmapping and hardware anisotropic filtering

- [ ] 1.1 Probe `maxAnisotropy` in `@takten/render-pixi` `gpuCaps` (`EXT_texture_filter_anisotropic` on WebGL2, `16` on WebGPU) and add quality-tier anisotropy caps (`low: 1`, `medium: 4`, `high: 8`) to `@takten/render` `quality.ts`. Verify with unit tests covering missing extension fallback (`1`), hardware clamping and tier bounds.
- [ ] 1.2 Enable default linear mipmap generation on standalone linear `Surface3D` samples in `three/device.ts`, propagate bounded `anisotropy` to `device.ts`, `modelLoader.ts` and `deviceGL.ts#bindSampler()` `WebGLSampler` objects while enforcing all-linear filter eligibility (forcing `anisotropy = 1` for nearest-filtered voxel textures). Verify with `render-pixi` unit tests and a grazing-plane + voxel-prop pixel check on WebGL2 and WebGPU (“Grazing floor and voxel prop in one view”, “Shared model texture with distinct samplers”).
- [ ] 1.3 Add versioned `anisotropy` and `deblock` fields and authoring hints to `Surface3D` in `@takten/graphics3d` with schema migration, regenerate docs via `bun run docs`, and verify authoring and command preset tests pass.

## 2. Explicit-gradient shader primitives and UV footprint math

- [ ] 2.1 Add `mapGrad(uv, ddx, ddy)` and `textureSampleGrad(tex, samp, uv, ddx, ddy)` to `@takten/build` `shaders/check.ts` and `shaders/emit.ts`, allow explicit-gradient calls inside non-uniform branches/loops while keeping `dFdx`/`dFdy` uniform-checked, and fix `textureSampleLevel` on `uMap` to preserve the `lod` argument. Verify with shader compiler unit tests and WebGL2/WebGPU parity captures (“Branched multi-tap sampling across WebGL2 and WebGPU”, “Explicit LOD preserved on uMap”).
- [ ] 2.2 Add `highp`-safe managed spatial shader helpers for normalized 2×2 UV Jacobian singular values (`pMax`, `pMin`), anisotropic mip scale `rho = max(pMin, pMax / maxAniso)`, and exact NPOT integer mip dimensions `max(1, base >> level)`. Verify with unit tests and GPU checks at 8:1 grazing angles and 45-degree camera yaw on 2048px+ NPOT coordinates (“Grazing large-texture derivatives stay finite and rotation-invariant”).

## 3. Pre-baked multi-mip ASTC pipeline and direct 3D upload

- [ ] 3.1 Extend `@takten/media/textures` (`astc.ts`, `plugin.ts`) to support `block` sizes through `12x12` and opt-in `mipmaps: true` with linear-space color mipmap downsampling (`max(1, dim >> 1)` NPOT steps) into a deterministic versioned multi-mip ASTC container, rejecting large-block lossy compression on declared data maps. Verify determinism across repeated builds and truncation/corruption rejection in `packages/tools/media/tests/textures.test.ts` (“Build and validate a multi-mip NPOT 3D ASTC asset”).
- [ ] 3.2 Integrate multi-mip ASTC decoding (`render-pixi/src/astc.ts`) and direct Three.js `CompressedTexture` upload in `three/device.ts` (bypassing uncompressed RGBA `RenderTarget` decode) and `three/modelLoader.ts` (with PNG/JPEG fallback when `readsAstc` is false), and update `three/measure.ts` to sum compressed block bytes across all mip levels. Verify with headless upload/fallback tests and memory-accounting checks (“Direct compressed upload on ASTC-capable hosts”).
- [ ] 3.3 Update `@takten/build` `targetAudit.ts` and `@takten/media/models` documentation to classify multi-mip ASTC variants, report compressed transfer and full mip-chain GPU bytes, flag orphan compressed files missing fallbacks, and verify zero runtime transcoder modules enter shipping bundles (“Audit a mini-game build with multi-mip 3D ASTC variants”).

## 4. Mipmap- and anisotropy-aware GPU deblocking and pixel oracle

- [ ] 4.1 Implement opt-in 3D GPU block-edge deblocking for ASTC textures (`block >= 6x6`) across both WebGL2 and WebGPU using uniform-flow gradients, normalized 2×2 Jacobian singular-value LOD, exact NPOT mip dimensions, trilinear inter-mip weight blending, interior early-out skipping, and `textureGrad` / `textureSampleGrad` neighbor taps, bypassed on fallback uncompressed textures, data maps and coarse single-block mips (“Uncompressed fallback and data-map guard”).
- [ ] 4.2 Add the presentation-only deblocking diagnostic inspection mode (`off | on | split | diff`, default gain `8`) and implement the synthetic NPOT per-mip `12x12` and `8x8` block-checkerboard GPU pixel oracle in `packages/backends/render-pixi/pixels/` testing trilinear-only (`aniso = 1`), 8:1 grazing (`aniso = 8`) and 45-degree diagonal yaw on WebGL2 and WebGPU (“Synthetic per-mip checkerboard under trilinear and grazing anisotropic views”, “Visualize active block-edge filter footprint”).

## 5. End-to-end qualification

- [ ] 5.1 Run `bun run check`, `bun run test`, targeted WebGL2 and WebGPU pixel oracle suites (`bun packages/backends/render-pixi/pixels/run.ts`) and `openspec validate --all --strict --no-interactive`, confirming zero simulation hash changes and zero 2D-only bundle regressions.

## Workflow follow-up

- Archive the change with `openspec archive harden-spatial-texture-filtering-and-astc-deblocking` after implementation and review pass all gates.
