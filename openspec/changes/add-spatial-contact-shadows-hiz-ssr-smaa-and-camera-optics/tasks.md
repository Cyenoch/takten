## 1. Shared Depth-Normal Prepass, Contact Shadows & Hi-Z SSR

- [ ] 1.1 Unify the opt-in depth-normal-roughness prepass in `packages/backends/render-pixi/src/three/` so GTAO, screen-space contact shadows, and Hi-Z SSR share a single prepass target tracked in `PhysicalResourceLedger`.
- [ ] 1.2 Implement IGN-jittered 6–8 tap screen-space contact shadows (`precision highp float;`, standard-Z and reversed-Z parity) modulating primary directional shadow visibility on `medium`/`high` tiers; verify elimination of foot/prop Peter Panning without darkening ambient or emissive terms.
- [ ] 1.3 Implement conservative odd-dimension-safe Hi-Z depth pyramid generation (`min` for standard-Z, `max` for reversed-Z) and bounded Hi-Z SSR traversal (`high` tier) sampling the roughness-mipmapped opaque color pyramid with smooth edge/grazing/roughness fallback to `ReflectionProbe3D`/IBL across WebGL2 and WebGPU.

## 2. Single-Frame Deterministic Post-Process AA (SMAA 1x & FXAA 3.11)

- [ ] 2.1 Add post-process AA policy (`"off" | "auto" | "fxaa" | "smaa"`) to camera/view render options and implement lazy-initialized 3-pass SMAA 1x (`SMAANode` on WebGPU, `#version 300 es` `highp` GLSL + embedded Area/Search LUTs on WebGL2) for `medium`/`high` and FXAA 3.11 for `low` on non-MSAA views.
- [ ] 2.2 Verify bit-identical single-frame determinism across repeated captures, zero bundle/VRAM allocation when unused, and automatic skip when hardware MSAA is active under `"auto"`.

## 3. Physical Camera Optics (Auto-Exposure, Bokeh DoF, 3D LUT)

- [ ] 3.1 Implement stall-free GPU log-luminance auto-exposure (64-bin compute histogram on WebGPU, clamped log-luma mip reduction + 1x1 ping-pong adaptation target on WebGL2, plus deterministic `snap` on view reset) with safe zero-luminance clamping.
- [ ] 3.2 Implement depth-guided near/far-separated Bokeh Depth-of-Field in linear HDR space before tone mapping, and add `.cube` 3D LUT ingestion (`@takten/media` / `@takten/assets`) + half-texel-aligned `Data3DTexture` grading (`sampler3D` on WebGL2, `Lut3DNode` on WebGPU) after tone mapping.
- [ ] 3.3 Add cross-backend visual and numerical regression tests covering contact shadows, Hi-Z SSR, SMAA/FXAA, black-frame auto-exposure safety, near/far DoF silhouette isolation, and identity 3D LUT round-trip accuracy; run `bun run check` and `bun run test`.
