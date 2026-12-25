# Design: HDR IBL, Procedural Physical Sky, and Reflection Probes

## Context

In `packages/backends/render-pixi/src/three/scene.ts:1546`, `Sky3D.image` currently flows through `this.device.sample(background, "environment")`, which triggers `PMREMGenerator.fromEquirectangular()` inside `packages/backends/render-pixi/src/three/device.ts:517-530`. That couples visible sky resolution to PMREM cubemap prefiltering and wastes an extra `RGBA16F` cubemap per sky texture. Meanwhile, `Platform.loadImage` only decodes 8-bit LDR images, capping IBL specular luminance at `1.0`, and `Environment3D` supports only a single global environment per camera.

## Goals / Non-Goals

- **Goals**:
  - Decouple visible sky sampling (`"sky"` role) from IBL prefiltering (`"environment"` role).
  - Ingest `.hdr` (RGBE) and `.exr` linear HDR environments via installed Three.js `HDRLoader` / `EXRLoader` with `RGBA16F` residency and explicit ledger tracking.
  - Provide compact multi-LUT procedural physical sky and aerial perspective with synchronized throttled PMREM generation.
  - Provide localized `ReflectionProbe3D` box/sphere volumes with parallax-corrected cubemaps and SH L2 diffuse irradiance.
- **Non-Goals**:
  - Ray-traced reflections, dynamic per-frame probe cubemap re-rendering on `low` tier, or volumetric cloud simulation.

## Architecture & Decisions

### 1. Dedicated `"sky"` Texture Role in `SpatialDevice`

- Extend `TextureRole` in `packages/backends/render-pixi/src/three/device.ts` from `"color" | "premultiplied" | "data" | "environment"` to include `"sky"`.
- For `"sky"`:
  - Skip `PMREMGenerator`.
  - Set `EquirectangularReflectionMapping`, `LinearFilter`, and `ClampToEdgeWrapping` on V (`RepeatWrapping` on U so `Sky3D.yaw` wraps seamlessly across the seam).
  - Use `HalfFloatType` when the source is HDR and `caps().halfFloatTargets` is true; otherwise `UnsignedByteType` with linear working conversion.
- When `Sky3D.image === Environment3D.image`, both roles reuse the decoded linear image target (`inputs.sky` / shared decoded source) and only `"environment"` invokes `PMREMGenerator.fromEquirectangular()`.

### 2. Linear HDR Environment Loading (`.hdr` / `.exr`)

- Add an `"environment"` (or HDR image variant) asset descriptor in `packages/core/assets` and offline validation/pass-through optimization in `packages/tools/media` (verifying magic headers, dimensions, finite texel radiance, optional build-time resize/mip clamp for mini-game byte budgets).
- Runtime decoding inside `packages/backends/render-pixi/src/three/` uses `HDRLoader` (`three/addons/loaders/HDRLoader.js` — avoiding deprecated `RGBELoader`) and `EXRLoader` (`three/addons/loaders/EXRLoader.js`) wrapped in Effect `Effect.try` inside `Scope`-managed asset loading (never inside per-frame hot loops).
- Decoding produces a `DataTexture` (`HalfFloatType`, `LinearSRGBColorSpace`, `EquirectangularReflectionMapping`). On hosts where `caps().halfFloatTargets === false`, apply deterministic bounded peak compression into `UnsignedByteType` before PMREM upload.
- Track exact byte size (`width * height * 8` for `RGBA16F` + PMREM cube bytes) in `PhysicalResourceLedger`.

### 3. Procedural Physical Sky & Aerial Perspective LUTs

- Extend `Sky3D` in `packages/features/graphics3d/src/components.ts` with opt-in fields:
  - `mode: enumField(["image", "physical"], "image")`
  - `turbidity`, `rayleigh`, `mieCoefficient`, `mieDirectionalG`, `ozone`, `altitudeKm`, `groundAlbedo`, `sunEntity` (or automatic binding to the view's highest-priority directional `Light3D`), `aerialPerspective: bool(false)`.
- Allocate four compact `RGBA16F` LUTs per unique atmosphere parameter hash (pooled per `SpatialDevice`):
  1. **Transmittance LUT**: `256 x 64` 2D texture parameterized by `(altitude, cosZenith)` — recomputed only when atmosphere coefficients change.
  2. **Multi-Scattering LUT**: `32 x 32` 2D texture approximating isotropic higher-order scattering — recomputed only when atmosphere coefficients change.
  3. **Sky-View LUT**: `192 x 108` 2D texture using non-linear horizon-concentrated latitude-longitude mapping — updated only when sun direction or camera altitude changes past epsilon.
  4. **Aerial Perspective LUT** (opt-in on `medium`/`high` when 3D float targets are supported): `32 x 32 x 32` frustum-aligned froxel volume storing `(inScattering.rgb, transmittance)` evaluated per slice; falls back to analytical transmittance + single-scatter height fog on hosts without 3D float targets.
- All custom GLSL ES 3.00 shaders start with `precision highp float;` and guard planetary radius subtraction (`r - R_planet`) in `highp` kilometers (not meters) so `fp32` precision never collapses at planetary scale (`6360 km`).
- Synchronized IBL: when `Environment3D` selects the view's physical sky (`sourceMode: "sky"`), render the Sky-View LUT into a low-res equirectangular scratch target and run `PMREMGenerator.fromEquirectangular()` only when sun elevation/azimuth deltas exceed the configured threshold (e.g. `>= 1 degree`).

### 4. Localized `ReflectionProbe3D` Volumes

- Define `ReflectionProbe3D` in `packages/features/graphics3d/src/components.ts`:
  - `shape: enumField(["box", "sphere"])`
  - `halfExtentX/Y/Z` (or `radius`), `blendDistance`, `priority: i32(0)`
  - `boxProjection: bool(true)`
  - `image: u32(0)` (baked HDR/LDR equirectangular or cubemap asset; optional runtime capture handle)
  - `intensity: f32(1)`, `layer: u8(0)`
- Precompute L2 Spherical Harmonics (9 RGB coefficients) via Three.js `LightProbeGenerator.fromCubeRenderTarget()` (or direct equirectangular integration) when a probe loads, storing both the PMREM cubemap and SH L2 coefficients per probe.
- Per view, cull probes against the camera frustum and sort deterministically by `(priority desc, distance asc, entityId asc)`, clamping to tier budgets (`low: 1`, `medium: 4`, `high: 8`).
- Receiver shading:
  - **Box-projected parallax correction**: transform fragment world position `P` and reflection vector `R` into probe-local space; guard denominator via `vec3 invR = 1.0 / (abs(R_local) < 1e-5 ? signNonZero(R_local) * 1e-5 : R_local);` to avoid division by zero and `fp16` overflow, compute intersection distances `tMax = min(t1.x, min(t1.y, t1.z))`, and sample `(P_local + R_local * tMax)` from the probe PMREM.
  - **Smooth blend**: assign up to two dominant overlapping probes per mesh/cluster (or blend the highest-priority probe against global `Environment3D`) using normalized signed distance across `blendDistance`.
  - Implement matching WebGL2 (`onBeforeCompile` isolated per-material program key) and WebGPU (TSL `envNode` / `irradianceNode`) hooks.

## Risks / Trade-offs

- **PMREM update cost on rapidly spinning sun**: Re-running `PMREMGenerator` every frame costs ~0.5–1.5 ms on mobile GPUs. Mitigate by gating physical-sky PMREM refreshes behind an angular delta threshold and optional minimum frame interval.
- **Per-receiver probe blending vs shader permutations**: Sampling 2 local probes per fragment adds texture binds. Mitigate on WebGL2 by selecting the top 1–2 probes per draw call (by bounding-sphere center) and passing probe box inverse transform + blend weight as per-draw uniforms, keeping a single shader variant per material.
- **Planetary-scale floating-point precision**: Computing `dot(p, p) - R*R` in meters overflows `fp32`. All atmosphere math runs in kilometers in `highp`.
