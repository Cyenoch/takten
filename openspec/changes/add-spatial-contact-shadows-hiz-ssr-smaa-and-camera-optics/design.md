# Design: Contact Shadows, Hi-Z SSR, SMAA 1x, and Physical Camera Optics

## Context

Takten's linear post-processing chain (`unify-linear-spatial-post-processing`), single-pass opaque depth/color capture (`unify-spatial-pipeline-parity-and-single-pass-opaque`), and roughness-mipmapped opaque pyramid (`add-transmission-pyramid-wboit-and-msaa-blend-preservation`) provide all prerequisite buffers needed for high-leverage screen-space shading and camera optics with zero redundant scene geometry passes.

## Goals / Non-Goals

- **Goals**:
  - Eliminate fine-geometry shadow Peter Panning via IGN-jittered screen-space contact shadows.
  - Deliver fast O(log N) roughness-aware local reflections via a conservative Hi-Z depth pyramid + SSR on `high` tier.
  - Provide crisp single-frame deterministic edge anti-aliasing (SMAA 1x / FXAA 3.11) whenever MSAA is unavailable.
  - Add presentation-only log-luminance auto-exposure, near/far-separated Bokeh DoF, and 3D LUT color grading cleanly inside the linear HDR post pipeline.
- **Non-Goals**:
  - Temporal AA (TAA) or temporal reprojection buffers that introduce ghosting or non-deterministic frame history dependencies.
  - Full-frame ray-traced GI or reflections.

## Architecture & Decisions

### 1. Pipeline Stage Order (Extending Linear Post-Processing)

All passes execute inside `SpatialDevice.draw` / the unified linear post chain, gated strictly by per-camera opt-in config and quality tier:

1. **Opaque Pass** -> produces `picture.opaque` (linear HDR color + depth + optional view-space normal / roughness target when Hi-Z SSR or GTAO requests it).
2. **Hi-Z Depth Pyramid** (only when Hi-Z SSR is enabled on `high`):
   - `R32F` (or `R16F` fallback when `R32F` non-renderable) mip chain from `picture.opaque.depthTexture`.
   - Reduction operator: `min` for standard-Z (`0=near, 1=far`), `max` for reversed-Z (`1=near, 0=far`).
   - **Odd-dimension conservative rule**: when parent width (or height) is odd (`(prevW & 1) == 1`), sample 3 texels along that axis (`2x3`, `3x2`, or `3x3`) so rightmost/bottommost occluders are never dropped!
3. **Screen-Space Contact Shadows** (opt-in on `medium`/`high`, half-res or full-res `R8`):
   - 6–8 uniform view-space steps along primary directional light direction (`maxDistance` default `0.4–1.0 m`, depth `thickness` default `0.05–0.15 m`), jittered by Interleaved Gradient Noise (`IGN(gl_FragCoord.xy)`) to break banding without temporal jitter.
   - Multiplies into primary directional shadow visibility before transparent passes (or applied during lit opaque shading / deferred contact-shadow screen multiply on direct directional term; cleanest non-invasive path on Forward+ is a half-res depth-bilateral contact-shadow mask modulated cleanly into primary direct radiance or shaded directly inside the directional shadow chunk using the depth prepass from `upgrade-spatial-lighting-ao-tonemapping-and-volumetrics`!).
   - Because `upgrade-spatial-lighting-ao-tonemapping-and-volumetrics` already provides an opt-in depth prepass for GTAO, evaluating the 6-tap contact shadow directly inside the directional light shadow factor (sampling the depth prepass!) preserves exact specular+diffuse separation (ambient/IBL/emissive are NEVER wrongly darkened!).
4. **Roughness-Aware Hi-Z SSR** (opt-in on `high` tier, half-res `RGBA16F` + depth-normal bilateral upsample):
   - Requires view-space normal + roughness (from the depth-normal prepass or MRT attachment on opaque pass).
   - Early-out when `roughness > maxRoughness` (default `0.65`) or sky depth.
   - Traverse the Hi-Z mip pyramid starting at mip 0, stepping to coarser mips when ray depth is strictly in front of Hi-Z cell depth and dropping back toward mip 0 on cell intersection, strictly capped at `MAX_HIZ_ITERATIONS = 32` (preventing GPU TDR hangs!).
   - Validate hit thickness against `thickness` tolerance; sample the roughness-mipmapped opaque pyramid (from `add-transmission-pyramid-wboit-and-msaa-blend-preservation`) at `lod = roughness * maxPyramidLod`.
   - Attenuate hit confidence smoothly by screen-border fade, grazing-angle fade (`dot(R, -V)`), and roughness ramp; composite specularly over the IBL indirect specular contribution so missed rays fall back seamlessly to `ReflectionProbe3D` / global `Environment3D`.
5. **Linear HDR Camera Optics** (before tone mapping):
   - **Bokeh Depth-of-Field** (opt-in on `medium`/`high`): compute signed linear Circle of Confusion `coc = clamp((depth - focusDistance) / depth * cocScale, -maxBlur, maxBlur)`. Split into half-res **Near field** (dilated CoC so foreground bleeds softly over sharp midground) and **Far field** (CoC-weighted scatter-as-gather Vogel disk / 16–24 tap kernel so sharp foreground never bleeds into blurred background!), then composite near/far over full-res linear HDR.
   - **Auto-Exposure** (opt-in): compute 64-bin log-luminance histogram (WebGPU compute shader with shared workgroup atomics; WebGL2 compact mip-downsample average of clamped `log2(max(luma, 1e-4))` weighted by center-bias vignette into a 1x1 `R16F` target — zero CPU readback stalls on GPU, or 1-frame-delayed PBO readback / pure GPU exposure texture lookup in the tone-mapping pass!). Pure GPU 1x1 exposure state texture ping-pong updated with `dt * (target > current ? speedUp : speedDown)` achieves **zero GPU-CPU pipeline stalls** on both WebGL2 and WebGPU!
6. **Tone Mapping & 3D LUT Color Grading**:
   - Apply exposure (manual or GPU auto-exposure texture) -> Tone Mapping (Khronos Neutral / AgX / ACES / Linear from `upgrade-spatial-lighting-ao-tonemapping-and-volumetrics`) -> Optional **3D LUT** (`16^3` or `32^3` parsed from `.cube` offline in `@takten/media` into compact raw RGB/RGBA binary asset, uploaded as `Data3DTexture` with `LinearFilter`, sampled with half-texel inset `rgb * ((N - 1.0) / N) + 0.5 / N` via `sampler3D` in WebGL2 and `Lut3DNode` in WebGPU).
7. **Single-Frame Edge Anti-Aliasing (SMAA 1x / FXAA 3.11)** (after tone mapping / sRGB display conversion, before final 8-bit dither):
   - Active when `aa === "smaa"` or `aa === "fxaa"`, or when `aa === "auto" && samples === 0`.
   - **SMAA 1x (`medium`/`high`)**:
     - Pass 1: Color/luma edge detection with local contrast adaptation (`RG8` edge target).
     - Pass 2: Blending weight calculation using compact embedded `AreaTex` (`160 x 560 RG8`) and `SearchTex` (`64 x 16 R8`) uploaded once per device (`RGBA8` weight target).
     - Pass 3: Neighborhood bilinear blend into display target.
     - WebGPU reuses Three.js `0.188.0`'s bundled `SMAANode` (`three/addons/tsl/display/SMAANode.js`); WebGL2 implements the matching 3-pass `#version 300 es` GLSL with `precision highp float;`.
   - **FXAA 3.11 (`low`)**: single-pass luma-based subpixel edge AA (`FXAANode` on WebGPU, `#version 300 es` GLSL on WebGL2) with zero intermediate targets.

## Risks / Trade-offs

- **Zero-stall GPU auto-exposure vs deterministic snapshot tests**: Exponential adaptation depends on presentation frame delta `dt`; expose a deterministic `autoExposure.snap` / `reset()` hook on view reset or seek so deterministic visual tests and cutscenes converge immediately without waiting for adaptation frames.
- **SMAA embedded LUT size**: `AreaTex` (160x560 RG8 = ~179 KB raw, ~18 KB PNG/compressed) and `SearchTex` (~1 KB) must be lazy-loaded/generated only when SMAA is actually requested so `low`-tier mini-games pay zero bundle or VRAM cost when SMAA is unused.
- **Hi-Z SSR normal buffer overhead**: Only allocate the view-space normal+roughness target when a view actually enables Hi-Z SSR or GTAO (sharing the exact same depth-normal prepass target across GTAO, Contact Shadows, and Hi-Z SSR so the prepass runs at most ONCE per view!).
