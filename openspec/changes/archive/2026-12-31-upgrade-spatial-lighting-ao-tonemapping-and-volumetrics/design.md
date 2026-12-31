# Design

## Context

The original two-value environment selector used linear transfer for its neutral entry. Planar HDR conversion used a power approximation while the spatial display pass already had the piecewise sRGB transfer. Bloom used four initial samples and a five-tap downsample. The WebGPU fluid renderer integrated smoke and fire at fixed midpoints. Three r188 already accounted for material visibility in both indirect diffuse and indirect specular light.

## Goals / Non-Goals

**Goals:**

- Expose Three.js `0.188.0`'s native Khronos PBR `NeutralToneMapping` and `AgXToneMapping` alongside `ACESFilmicToneMapping` and explicit `LinearToneMapping` on both WebGL2 and WebGPU.
- Eliminate HDR specular bloom fireflies and moving-pixel pulsing via partial Karis average + 13-tap overlapping downsampling, and align post-pass sRGB math to exact IEC 61966-2-1 transfer.
- Use Three's roughness-dependent specular occlusion on lit materials and opt-in half-resolution GTAO with cross-bilateral depth upsampling.
- Upgrade volumetric raymarching with IGN ray-start jitter, analytical energy-conserving step integration, Henyey-Greenstein phase scattering and a WebGL2 `sampler3D` raymarch presentation path.

**Non-Goals:**

- Temporal reprojection (TAA), ray-traced AO or WebGL2 fluid simulation.
- Changing ECS simulation state or 2D-only build graphs.

## Decisions

### Tone mapping and exact IEC 61966-2-1 sRGB transfer

- Use `["neutral", "agx", "aces", "linear"]` on newly authored environments, defaulting to Khronos PBR Neutral. Migrate version 1 neutral and omitted full values to `"linear"`. Preserve explicit ACES and sparse overrides. A camera without an environment uses linear transfer.
- Resolve one curve after scene effects, Bloom and exposure. An environment multiplier and the exposure in stops from `ColorAdjust` compose with the existing view meter. Reject an additional `ColorAdjust.tonemap` when the environment supplies a curve. The display-linear path preserves unclipped radiance for the linear operator. Grading, outlines, display effects and final sRGB transfer follow the resolve.
- WebGL2 uses Three's `tonemapping_pars_fragment` and WebGPU uses `renderOutput`. Native WGSL shares the existing ACES and AgX contrast functions and applies the corresponding environment transforms to straight linear RGB. The AgX look uses its own 2.2 exponent before the display transfer.
- Use the IEC 61966-2-1 piecewise functions for planar HDR, linear display stages, tint, LUT lookups and Bloom inputs. Decode straight sRGB and restore coverage. Encode once at the display boundary. The native and browser WGSL kernels share the same functions.

### Firefly-free 13-tap Bloom with partial Karis average

- Sample 13 bilinear taps in four overlapping corner groups and one center quad. Weight each four-tap mean by `1 / (1 + luminance(mean))`, giving the center quad the same base weight as the four corner groups together. For partial suppression, blend the normalized estimate equally with the original center mean. This preserves more of a moving highlight's energy. The initial pass thresholds linear input before exposure.
- Upgrade `BLOOM_DOWN` (both GLSL and WGSL) to the standard 13-tap weighted overlapping filter (`0.125` center + `0.125` × 4 inner diagonals + `0.0625` × 4 edges + `0.03125` × 4 corners), keeping `BLOOM_UP`'s 9-tap tent filter unchanged.
- Both passes stay strictly `precision highp float;` / `f32` and reuse the existing `BloomPass` target chain with zero extra render targets.

### Specular AO and opt-in half-resolution GTAO

- Three r188 already derives specular occlusion from the view angle, material roughness and ambient visibility. Preserve the native multi-bounce and clearcoat terms. Multiply the existing map visibility by the screen-space factor once, before Three evaluates indirect lighting. WebGL2 extends `aomap_fragment` and WebGPU passes `ao` through the material context.
- `Environment3D.aoStrength` defaults to 0 and lies in [0, 1]. `aoRadius` defaults to 0.75 metres and must be finite and positive for active AO. Low quality disables the effect. Medium uses one slice and four steps per side. High uses two slices and six steps per side.
- The shared prepass provides the depth and material normals required by forward lighting. Use inverse projection with the camera's depth convention to reconstruct view-space positions. Rotate each slice with deterministic interleaved gradient noise, integrate the cosine-weighted arc between both horizons and normalize against the open arcs at those azimuths.
- Round each half-resolution dimension up. The horizon and horizontal filter targets store normalized eight-bit visibility. The companion change `add-visibility-bitmask-ssil-bent-normals-and-sss` packs the view-space direction into RGB and visibility into alpha on these two RGBA8 targets. The full-resolution pass combines vertical filtering with bilateral upsampling. Its mask carries contact shadows, ambient visibility and a two-channel octahedral bent normal.
- The spatial device owns these native Three render targets with the view picture. Track their size and lifetime in `PhysicalResourceLedger` and the per-view diagnostic. Reuse that view's mask for contact shadows. The unlit, transparent, sky, emissive and UI contributions remain independent of ambient visibility.

### Physically based volumetric raymarching and WebGL2 `sampler3D`

- Use one presentation path for supplied grids and computed fields. The spatial device owns the visible meshes, shared depth snapshot, resource tracking and disposal. Its WebGL2 program samples a high-precision `sampler3D`. The WebGPU program uses a Three `texture3D` node and a WGSL function. Load the WebGPU solver only for a qualified particle compute device.
- `bindVolumeTexture` retains the latest complete linear RGBA8 array across device generations. Green carries heat, blue carries density and X varies fastest. Each grid has at most 1,048,576 cells and each dimension fits the WebGL2 minimum limit of 256. The budget charges both the CPU copy and the single-level device texture. Both volume sources share the 128 MiB, 67,108,864 cell visit and 256 ray sample limits.
- Compose the camera-to-volume matrix in double precision before the uniform upload. Reconstruct the segment from the near plane to opaque depth in local metres and intersect it with the box. March in normalized texture coordinates, keeping the physical step length for integration. Jitter the first point inside the first step using a deterministic top-left interleaved gradient noise sample. The phase cosine is the dot product of the ray direction and the direction toward the selected sun. This also covers orthographic rays and cameras inside the box.
- Clamp finite `anisotropy` to [−0.95, 0.95], defaulting to zero. Use `(1 - g²) / (4π (1 + g² - 2g cosθ)^(3/2))` for the primary directional light. Ambient radiance integrates over the sphere and secondary directional lights use the isotropic phase `1 / (4π)`.
- For step length `ds` and extinction `σ = density × extinction`, integrate the emission and scattering source using `(1 - exp(-σ ds)) / σ`, then multiply transmittance by `exp(-σ ds)`. For `τ = σ ds < 0.001`, evaluate `ds (1 - τ/2 + τ²/6)` to retain emission at zero extinction and avoid cancellation near zero.

## Risks / Trade-offs

- PBR Neutral compresses bright highlights and shifts dark greys. Select `"linear"` for colour references and cameras that own a custom post curve.
- GTAO costs two half-resolution targets and widens the full-resolution visibility mask. Disable it on low quality or at zero strength. Other depth readers retain the shared prepass until the last reader retires.
- A fixed noise pattern removes temporal jitter on stationary cameras. A moving boundary still exhibits finite sampling and display quantization error. The [verification record](verification.md) reports the residual on the bounded fixtures.

## Migration Plan

1. Migrate the environment selector and update reference scenes and authoring validation.
2. Use the existing linear post graph for the piecewise transfer and Bloom filters.
3. Combine map and view visibility before Three evaluates indirect lighting.
4. Keep solver sampling, seek and reconstruction on WebGPU. Use `bindVolumeTexture` when the caller supplies voxels on either backend.
