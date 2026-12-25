# Design: Multi-Bounce GTAO, Bent Normals, Visibility-Bitmask SSIL, and Subsurface Scattering

## Context

`upgrade-spatial-lighting-ao-tonemapping-and-volumetrics` adds half-res GTAO, and `add-spatial-contact-shadows-hiz-ssr-smaa-and-camera-optics` unifies a shared depth-normal-roughness prepass. Extending that shared pass with multi-bounce GTAO, bent normals, 32-bit visibility-bitmask SSIL, and separable/thin SSS closes the indirect-lighting and organic-shading gap without requiring hardware ray tracing or temporal ghosting.

## Goals / Non-Goals

- **Goals**:
  - Upgrade GTAO with Jimenez 2016 multi-bounce albedo energy recovery and Bent Normal output for accurate diffuse + specular IBL bending.
  - Add single-frame 32-bit visibility-bitmask SSIL/SSGI (Therrien et al. 2023) reusing the opaque depth + roughness color pyramid.
  - Add dual-mode Subsurface Scattering (`"thin"` backlit translucency + `"separable"` Jimenez 2015 SSSSS isolating diffuse from specular).
- **Non-Goals**:
  - Multi-frame temporal GI accumulation or hardware ray-traced global illumination.

## Architecture & Decisions

### 1. Multi-Bounce GTAO & Bent Normals

- Pack GTAO output into a single half-res `RGBA8` / `RGBA16F` target: `.xyz = oct-encoded or normalized view-space Bent Normal`, `.w = scalar GTAO` (still 1 texture target!).
- **Multi-bounce polynomial (Jimenez 2016 Eq. 11)** evaluated during PBR lighting composite in `highp`:
  ```glsl
  vec3 multiBounceAO(float ao, vec3 albedo) {
    vec3 a =  2.0404 * albedo - 0.3324;
    vec3 b = -4.7951 * albedo + 0.6417;
    vec3 c =  2.7552 * albedo + 0.6903;
    return max(vec3(ao), ((ao * a + b) * ao + c) * ao);
  }
  ```
- **Bent Normal IBL bending**:
  - Diffuse IBL samples irradiance along `normalize(mix(bentNormalWorld, normalWorld, 0.25))` scaled by `multiBounceAO`.
  - Specular IBL bends reflection direction subtly toward `bentNormalWorld` weighted by roughness and uses spherical-cap cone intersection between the reflection lobe cone and the bent unoccluded cone (`cosAperture = sqrt(1.0 - ao)`), preventing sky specular leaks inside shadowed pockets.

### 2. Visibility-Bitmask Screen-Space Indirect Lighting (SSIL / SSGI)

- Opt-in on `high` tier (`ssil: { enabled, radius, thickness, intensity }`), running at half resolution into an `RGBA16F` target (`.rgb = indirect bounce radiance`, `.a = visibility AO`), followed by a 2-pass separable depth-normal cross-bilateral filter + bilateral upsample.
- **32-bit Visibility Bitmask algorithm (Therrien et al. 2023)** in `precision highp float; precision highp int;`:
  - Rotate `N_slices = 2..4` hemisphere slices per pixel via Interleaved Gradient Noise (`IGN(gl_FragCoord.xy)`).
  - Along each slice, step `N_steps = 4..6` exponential radii across the Hi-Z / opaque depth buffer.
  - For each sample depth `z_s`, form front horizon angle `theta_front` and back horizon angle `theta_back` offset by constant world-space `thickness` (`z_s + thickness`).
  - Map `[theta_back, theta_front]` onto discrete sector indices `[b0, b1]` in `[0u, 31u]` (strictly clamped to avoid UB on `1u << 32u`!) to construct sector bitmask `uint sampleMask = bitCountMask(b0, b1)`.
  - Compute **newly occluded bits** `uint visibleMask = sampleMask & ~occludedBitmask; occludedBitmask |= sampleMask;`
  - If `visibleMask != 0u`, sample the opaque color mip pyramid at matching screen radius LOD (avoiding noise and fireflies!), multiply by cosine-weighted visibility `float(bitCount(visibleMask)) / 32.0` and back-face dot guard `max(0.0, dot(sampleNormal, -sampleDir))`, and accumulate into `indirectRadiance`!
  - Because `bitCount` (GLSL ES 3.00 `bitCount` / WGSL `countOneBits`) is a single GPU instruction and `thickness` stops thin foreground objects from setting bits behind them, thin railings and branches leak indirect bounce light naturally!

### 3. Dual-Mode Subsurface Scattering (`"thin"` & `"separable"`)

- Extend `Surface3D` in `packages/features/graphics3d/src/components.ts`:
  - `subsurfaceMode: enumField(["none", "thin", "separable"], "none")`
  - `subsurfaceColor: u32(0xff6644)`
  - `subsurfaceRadius: f32(0.015)` (world meters)
  - `thicknessMap: u32(0)` (linear `"data"` role)
- **`"thin"` mode** (leaves, grass, paper, cloth — runs inline in Forward PBR on all tiers):
  - Evaluate wrap backlit transmission per directional/local light:
    `vec3 H = normalize(L + N * distortion); float vDotH = pow(clamp(dot(V, -H), 0.0, 1.0), power);`
    `transmitted = lightRadiance * subsurfaceColor * (vDotH + ambientBack) * (1.0 - thickness);`
- **`"separable"` mode** (skin, marble, wax — `high` tier; falls back cleanly to `"thin"` wrap on `low`/`medium`):
  - Only when at least one visible entity uses `subsurfaceMode: "separable"`, split the opaque PBR pass output into MRT **diffuse** (`RGBA16F`, tagged with SSS profile mask/radius in `.a` or stencil bit) + **specular** (`RGBA16F`), OR mark SSS pixels via stencil bit `0x40` and write diffuse-only into the scatter buffer while accumulating specular separately.
  - Run 2 separable 1D passes (horizontal then vertical, 7–9 taps weighted by 3-Gaussian RGB diffusion profile scaled by `subsurfaceRadius / linearDepth` in screen UV space) ONLY on stencil-marked SSS pixels (`stencilFunc == EQUAL`), rejecting taps where `abs(tapDepth - centerDepth) > radius * depthFalloff`, then add back the crisp unblurred specular buffer!

## Risks / Trade-offs

- **WebGL2 `bitCount()` availability**: `bitCount(uint)` is core in GLSL ES 3.10+, NOT GLSL ES 3.00! Good catch!! On WebGL2 (GLSL ES 3.00), implement exact 5-instruction SWAR popcount helper:
  ```glsl
  uint popcnt32(uint x) {
    x = x - ((x >> 1u) & 0x55555555u);
    x = (x & 0x33333333u) + ((x >> 2u) & 0x33333333u);
    return (((x + (x >> 4u)) & 0x0F0F0F0Fu) * 0x01010101u) >> 24u;
  }
  ```
  On WebGPU (WGSL), use native `countOneBits(x)`. Catching that GLSL ES 3.00 constraint up front prevents runtime shader compile failure on WebGL2!
- **SSS stencil & MRT cost**: Gate the diffuse/specular split strictly to views containing at least one visible `subsurfaceMode: "separable"` material so non-SSS scenes pay zero extra bandwidth.
