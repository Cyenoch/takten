# Why

Even after upgrading shadow cascades, specular AA, tone mapping, Bloom, and GTAO, Takten's 3D viewport lacks four screen-space and camera-optics capabilities that separate raw PBR output from polished, grounded imagery:

1. **Shadow-map Peter Panning on fine contact geometry**: Even with Cascaded Shadow Maps and texel-scaled normal bias, small grounded details — character feet, grass blades, weapon grips, pebbles, and architectural trim — still detach subtly from their shadows due to finite shadow-map resolution and caster bias.
2. **No local screen-space specular reflections (Hi-Z SSR)**: Wet floors, polished marble, puddles, and glossy metals reflect only infinite skybox or static probe cubemaps, missing reflections of nearby characters, dynamic lights, props, and VFX visible in the frame.
3. **No single-frame post-process edge anti-aliasing when MSAA is unavailable**: On mobile hosts without multisampled `RGBA16F` renderbuffers, `low`/`medium` tiers, or views where MSAA is disabled, high-contrast geometric silhouettes exhibit harsh stair-stepping — while temporal AA (TAA) introduces ghosting and cross-frame state divergence undesirable for crisp deterministic presentation.
4. **No physical camera optics in the linear HDR post chain**: Moving between sunlit exteriors and dark interiors requires manual script hacks to adjust exposure; cinematic or tactical focus lacks depth-guided Bokeh Depth-of-Field; and art direction lacks hardware-accelerated 3D LUT color grading.

# What Changes

- **Screen-space contact shadows**: Add an opt-in short-range screen-space raymarch pass (6–8 IGN-jittered depth taps toward the primary directional light) on `medium`/`high` tiers that eliminates Peter Panning under feet, props, and small crevices without altering shadow-map biases.
- **Hierarchical-Z (Hi-Z) depth pyramid and screen-space reflections (SSR)**. Share the opaque surface prepass with contact shadows and GTAO. On opted-in `high` views, trace the nearest-depth hierarchy against the current camera, filter opaque radiance by roughness and smoothly fall back to the existing environment lighting.
- **Single-frame deterministic post-process edge AA (SMAA 1x & FXAA 3.11)**: Add deterministic single-frame edge anti-aliasing for non-MSAA views — 3-pass **SMAA 1x** (color/luma edge detection, embedded Area/Search LUT blending weights, neighborhood blend) on `medium`/`high` and **FXAA 3.11** on `low` — with zero temporal history buffers, zero ghosting, and identical frame-by-frame determinism across replays.
- **Physical camera optics (auto-exposure, Bokeh DoF, and 3D LUT color grading)**: Add opt-in presentation-only camera optics inside the linear HDR post-processing pipeline (`unify-linear-spatial-post-processing`): log-luminance histogram auto-exposure with bright/dark adaptation rates, depth-guided near/far-separated Bokeh Depth-of-Field, and `.cube` / `16^3`–`32^3` 3D LUT color grading (`Lut3DNode` on WebGPU, `sampler3D` on WebGL2).

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Expose opt-in view/camera controls and quality-tier gating for screen-space contact shadows, Hi-Z SSR, single-frame SMAA/FXAA edge AA, log-luminance auto-exposure, Bokeh DoF, and 3D LUT color grading.
- `system-rendering-shaders` — Specify `highp`-safe Hi-Z depth pyramid generation (standard-Z and reversed-Z parity), IGN-jittered contact shadow marching, SMAA 1x / FXAA 3.11 passes, log-luminance exposure reduction, near/far-separated CoC Bokeh filtering, and 3D LUT sampling across WebGL2 and WebGPU.

# Impact

- **Affected packages** include `packages/features/graphics3d`, `packages/render`, `packages/assets`, `packages/tools/media`, `packages/backends/render-pixi` and `packages/tools/build`.
- **Dependencies** include the existing Pixi fullscreen passes for display AA, matched WGSL and high-precision GLSL ES 3.00 shaders, and the SMAA 1x area and search data. Camera optics can reuse Three.js `0.188.0` bundled `Lut3DNode` and `DepthOfFieldNode` patterns on WebGPU. The change adds no runtime package.
- **Determinism**: Presentation-only post-processing and screen-space shading; single-frame edge AA guarantees deterministic per-frame outputs without temporal divergence; auto-exposure smoothing is presentation-only and never mutates simulation state.

# Non-Goals

- Temporal Anti-Aliasing (TAA) or temporal accumulation SSR/SSGI denoisers requiring per-object motion-vector G-buffers.
- Hardware ray-traced reflections or physical lens flare ghosting pipelines.
- Modifying fixed-step simulation or replay snapshots.
