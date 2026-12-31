## 1. Shared Depth-Normal Prepass, Contact Shadows & Hi-Z SSR

- [x] 1.1 Unify the opt-in depth-normal-roughness prepass in `packages/backends/render-pixi/src/three/` so GTAO, screen-space contact shadows, and Hi-Z SSR share a single prepass target tracked in `PhysicalResourceLedger`.
- [x] 1.2 Implement IGN-jittered 6–8 tap screen-space contact shadows (`precision highp float;`, standard-Z and reversed-Z parity) modulating primary directional shadow visibility on `medium`/`high` tiers; verify elimination of foot/prop Peter Panning without darkening ambient or emissive terms.
- [x] 1.3 Implement conservative odd-dimension-safe Hi-Z depth pyramid generation (`min` for standard-Z, `max` for reversed-Z) and bounded Hi-Z SSR traversal (`high` tier) sampling the roughness-mipmapped opaque color pyramid with smooth edge/grazing/roughness fallback to the active environment lighting across WebGL2 and WebGPU. Share prepass and budget, preserve transparent ordering, and verify physical target lifetimes and optional build cost.

## 2. Single-Frame Deterministic Post-Process AA (SMAA 1x & FXAA 3.11)

- [x] 2.1 Add the `"off" | "auto" | "fxaa" | "smaa"` policy per spatial view and destination. Implement lazy three-pass SMAA 1x for `medium`/`high` and FXAA 3.11 for `low` in the display graph using high-precision GLSL ES 3.00 and WGSL.
- [x] 2.2 Verify deterministic captures, unused shader/table elimination and zero unused AA allocations, current-frame MSAA selection, per-view isolation, alpha coverage, startup and device recovery.

## 3. Physical Camera Optics (Auto-Exposure, Bokeh DoF, 3D LUT)

- [x] 3.1 Implement stall-free GPU log-luminance auto-exposure (64-bin compute histogram on WebGPU, clamped log-luma mip reduction + 1x1 ping-pong adaptation target on WebGL2, plus deterministic `snap` on view reset) with safe zero-luminance clamping.
- [x] 3.2 Implement depth-guided near/far-separated Bokeh Depth-of-Field in linear HDR space before tone mapping, and add `.cube` 3D LUT ingestion (`@takten/media` / `@takten/assets`) + half-texel-aligned `Data3DTexture` grading (`sampler3D` on WebGL2, `Lut3DNode` on WebGPU) after tone mapping.
- [x] 3.3 Add cross-backend visual and numerical regression tests covering contact shadows, Hi-Z SSR, SMAA/FXAA, black-frame auto-exposure safety, near/far DoF silhouette isolation, and identity 3D LUT round-trip accuracy; run `bun run check` and `bun run test`.

## Verification

- The WebKit optics suite passed 71 checks on WebGL2 and 70 on WebGPU. A fully transparent reset starts at 0 EV clamped to the authored range. Subsequent empty frames retain the last measured EV. An opaque black frame still adapts toward the upper limit.
- WebGL2 uses RGBA16F throughout the 64 × 64 luminance mip chain and the two 1 × 1 exposure buffers. The test measured 43,704 bytes for these attachments, plus the full-size combine. This format matches the renderer's common HDR guarantee. A device exposing only the half-float extension remains unverified.
