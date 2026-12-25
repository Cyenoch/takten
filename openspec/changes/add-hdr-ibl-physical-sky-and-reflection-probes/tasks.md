## 1. Sky Background Role & HDR Environment Asset Pipeline

- [ ] 1.1 Add `"sky"` texture role to `packages/backends/render-pixi/src/three/device.ts` (equirectangular mapping, no PMREM pass, shared source reuse with `"environment"`) and update `scene.ts` `prepareView` to bind `Sky3D.image` via `"sky"`; verify crisp sky pixel output and zero redundant PMREM allocation in unit/render tests.
- [ ] 1.2 Add `.hdr` (RGBE) and `.exr` environment asset schema, validation, and offline media pipeline hooks in `packages/core/assets` and `packages/tools/media`; verify malformed files fail with file path and reason.
- [ ] 1.3 Wire Three.js `HDRLoader` and `EXRLoader` inside Effect-scoped loading in `packages/backends/render-pixi/src/three/` with `RGBA16F` upload, `PhysicalResourceLedger` byte attribution, and deterministic fallback when `halfFloatTargets === false`; verify HDR luminance `> 1.0` produces brighter specular highlights than clamped LDR.

## 2. Procedural Physical Sky & Aerial Perspective

- [ ] 2.1 Extend `Sky3D` and `Environment3D` in `packages/features/graphics3d/src/components.ts` with physical sky parameters and synchronized sky-to-IBL selection; regenerate docs (`bun run docs`).
- [ ] 2.2 Implement `RGBA16F` Transmittance (`256x64`), Multi-Scattering (`32x32`), Sky-View (`192x108`), and optional Aerial Perspective (`32x32x32`) LUT passes in `packages/backends/render-pixi/src/three/` for both WebGL2 (`precision highp float;`) and WebGPU (TSL/WGSL), including dirty-flag caching and angular-threshold PMREM refresh.
- [ ] 2.3 Add cross-backend visual and numerical regression tests verifying noon/sunset/twilight sky radiance continuity, zero `NaN`/`Inf` at horizon grazing angles, and fallback behavior without 3D float textures.

## 3. Localized Reflection Probes (`ReflectionProbe3D`)

- [ ] 3.1 Define `ReflectionProbe3D` ECS component and authoring metadata in `packages/features/graphics3d/src/components.ts` and register its lifecycle in `packages/backends/render-pixi/src/three/scene.ts`.
- [ ] 3.2 Implement per-probe PMREM + SH L2 irradiance precomputation (`LightProbeGenerator`), deterministic frustum culling/priority selection within quality-tier budgets, and `highp` zero-denominator-guarded parallax-corrected box projection across WebGL2 and WebGPU.
- [ ] 3.3 Add integration tests verifying indoor metallic receivers reflect local probe cubemap/irradiance, smooth boundary transitions across `blendDistance`, finite output for axis-aligned reflection rays, and `bun run check` + `bun run test` passing.
