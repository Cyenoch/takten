# Design

## Context

See `proposal.md` for motivation. Inspecting Takten's current 3D pipeline and installed Three.js `0.188.0`:

- Three.js `0.188.0` already ships multi-scattering GGX energy compensation (`computeMultiscattering`), directional shadow texel snapping is already implemented in `packages/backends/render-pixi/src/three/lights.ts`, and shadow distance fade is in `packages/backends/render-pixi/src/three/atmosphere.ts`.
- However, Three.js's built-in geometric roughness heuristic (`lights_physical_fragment.glsl.js:7-14` and `getGeometryRoughness.js:12-13`) only differentiates `nonPerturbedNormal` with an axis-aligned `max(abs(dFdx), abs(dFdy))` added linearly to roughness. It ignores normal-map frequency entirely and varies under camera roll.
- Neither built-in nor managed `@spatial pbr` materials apply horizon specular occlusion for normal-mapped IBL reflections.
- Three.js `0.188.0` already implements order-independent hashed alpha testing (`material.alphaHash` via `alphahash_fragment.glsl.js` on WebGL2 and `getAlphaHashThreshold.js` on WebGPU), but `Surface3D.alphaMode` in `packages/features/graphics3d/src/components.ts` only exposes `["opaque", "mask", "blend"]`.
- Both `packages/backends/render-pixi/src/three/deviceGL.ts:183-210` and `packages/backends/render-pixi/src/three/deviceGPU.ts:132-133` encode linear 3D output into 8-bit `rgba8unorm` with dithering disabled (`renderOutput(..., false)`), whereas 2D `packages/backends/render-pixi/src/uiSdfShader.ts:346` already applies IGN dithering to avoid 8-bit banding.

## Goals / Non-Goals

**Goals:**

- Suppress both geometric and normal-map specular shimmering in 3D lit materials across WebGL2 and WebGPU via variance-space shading-normal filtering and offline roughness-mip prefiltering.
- Eliminate normal-mapped IBL horizon leakage at negligible ALU cost.
- Reuse Three.js `0.188.0`'s native `alphaHash` implementation for `Surface3D.alphaMode: "hash"` with full parity across color, shadow and displayed pick passes.
- Eliminate 8-bit gradient banding on spatial display transfers while strictly preserving premultiplied alpha (`rgb <= a`) and deterministic exact-reference testing.

**Non-Goals:**

- Temporal anti-aliasing (TAA), jittered projection matrices or velocity buffers.
- Cascaded shadow maps (CSM) or baked lightmap GI.
- Changes to ECS Arena memory layout (except `Surface3D.alphaMode` enum expansion, which remains a 1-byte `u8`), simulation determinism or 2D-only packages.

## Decisions

### Package ownership and runtime boundaries

- `@takten/graphics3d` owns adding `"hash"` to `Surface3D.alphaMode`, updating authoring metadata and component schema migration.
- `@takten/render` owns `QualityTier` specular anti-aliasing parameters (`specularAaVariance`, `specularAaThreshold`) and view-level display debanding toggle (`deband`, defaulting to `true` on 8-bit display targets and overridable in diagnostic/pixel-test harness).
- `@takten/media` owns deterministic offline normal-to-roughness variance mipmap prefiltering and linear-space color mipmap downsampling (composing cleanly with pre-baked multi-mip delivery).
- `@takten/render-pixi` owns WebGL2 and WebGPU shader hooks for shading-normal specular AA, horizon specular occlusion, `alphaHash` material/pick/instancing integration, and display-transfer debanding.
- All runtime frame paths remain synchronous, Effect-free and free of Bun/Node APIs.

### Shading-normal variance specular anti-aliasing

- Inject into Three.js lit materials (`MeshStandardMaterial`, `MeshPhysicalMaterial`, and `@spatial pbr` programs) after normal mapping / `tangentNormal` evaluation, executing strictly in `highp` (`f32` in WGSL):
  ```glsl
  vec3 tkDnDx = dFdx(normal);
  vec3 tkDnDy = dFdy(normal);
  float tkVariance = tkSpecularAa.x * (dot(tkDnDx, tkDnDx) + dot(tkDnDy, tkDnDy));
  float tkKernelAlpha2 = min(2.0 * tkVariance, tkSpecularAa.y);
  float tkAlpha = roughnessFactor * roughnessFactor;
  float tkFilteredAlpha2 = min(1.0, tkAlpha * tkAlpha + tkKernelAlpha2);
  roughnessFactor = clamp(sqrt(sqrt(tkFilteredAlpha2)), 0.045, 1.0);
  ```
- Why variance addition in GGX `alpha^2` (`roughness^4`) over final shading normal rather than keeping Three.js's built-in `nonPerturbedNormal` linear addition:
  - Uses `dot(dn/dx, dn/dx) + dot(dn/dy, dn/dy)`, which is mathematically rotation-invariant across camera roll and screen orientation.
  - Operates on the perturbed shading `normal`, catching high-frequency normal-map aliasing as well as curved silhouette geometry.
  - Combines variances in quadrature inside GGX `alpha^2` space with a clamped maximum kernel (`tkSpecularAa.y`, default `0.18`–`0.20`, variance scale `tkSpecularAa.x`, default `0.15`–`0.25`) so already-rough materials are barely shifted while glossy surfaces lose sparkling spikes without washing out.
  - Neutralizes Three.js's duplicate axis-aligned `geometryRoughness` additive step on hooked materials so roughness is not double-inflated.
- Quality tiers: enabled on `medium` and `high`; optional/disabled on `low` if budget-constrained (or kept enabled with minimal 2-dot ALU cost when profiling confirms negligible impact).

### Offline normal-variance roughness mipmap prefiltering

- When generating pre-baked mipmaps for paired `(normalMap, metallicRoughnessMap)` assets (same UV set and matching or resampled dimensions):
  1. Unpack base-level tangent-space normals to unit 3D vectors `n_i = normalize(texel * 2 - 1)`.
  2. For each mip level `L >= 1`, average the 2×2 (or NPOT box-weighted) child normals **without** immediately renormalizing, and record the mean vector length `len = clamp(length(nAvg), 1e-4, 1.0)`.
  3. Re-normalize `nAvg / len` when writing the mip `L` normal texel.
  4. Estimate the lost sub-texel normal variance `sigma2 = max(0.0, (1.0 - len) / len)` (clamped to `[0, 1]`), map it into the paired GGX roughness channel (`alpha = r * r`, `rOut = sqrt(sqrt(min(1.0, alpha * alpha + 2.0 * sigma2)))` — or equivalent perceptual-roughness variance quadrature) and write the updated green channel of mip `L` of the paired roughness texture.
- Only runs when explicitly enabled in media texture/model config and when the paired roughness image is not shared across incompatible normal maps (otherwise splits the roughness image cleanly during build compilation, matching `@takten/media/models`'s existing role-splitting pattern).
- Zero runtime fragment cost; complements runtime screen-space specular AA by eliminating normal-map mip aliasing even when normal-map frequency is already minified past mip 0.

### Horizon specular occlusion for normal-mapped IBL

- On normal-mapped lit surfaces (built-in `normalMap` or `@spatial pbr` `tangentNormal`) when environment lighting is active:
  - Compute view-space reflection vector `R = reflect(-geometryViewDir, normal)` and evaluate `float horizon = clamp(1.0 + 1.3 * dot(R, geometryNormal), 0.0, 1.0);` and scale indirect specular radiance by `horizon * horizon`.
  - Cost is 3 scalar/dot ops per fragment; prevents bright IBL sky reflections from leaking across grazing normal-mapped creases and silhouettes.
  - On flat surfaces where `normal == geometryNormal`, `dot(R, geometryNormal) == dot(V, geometryNormal) >= 0`, so `horizon == 1.0` (strictly identity — zero darkening of unperturbed surfaces).

### Hashed alpha testing (`Surface3D.alphaMode: "hash"`)

- Reuse Three.js `0.188.0`'s built-in `material.alphaHash = true` (which executes Wyman-McGuire object-space hashed alpha testing on both WebGL2 `alphahash_fragment` and WebGPU `getAlphaHashThreshold`), setting `transparent = false`, `depthWrite = true` and `alphaTest = 0`.
- Subtraction win: avoids writing or maintaining a duplicate custom hash shader while gaining instant WebGL2/WebGPU parity, shadow-pass depth coverage and opaque-bucket instancing without transparent back-to-front sorting.
- Ensure `packages/backends/render-pixi/src/three/pick.ts` and `packages/backends/render-pixi/src/three/viewMaterials.ts` propagate `alphaHash = true` onto the pick material and shadow depth material so displayed-frame picking and shadows agree exactly with the rendered hashed fragments.
- `Surface3D` schema version increments cleanly with migration preserving existing `"opaque" | "mask" | "blend"` values.

### Premultiplied-safe 8-bit display-transfer debanding

- In `packages/backends/render-pixi/src/three/deviceGL.ts:183-210` (display encode shader) and `packages/backends/render-pixi/src/three/deviceGPU.ts:132-133` (display encode pass):
  - Apply deterministic screen-space triangular-PDF dithering (`±1.0 / 255.0` zero-mean, computed from IGN hash on `gl_FragCoord.xy` / `position.xy`) **only** when encoding into an 8-bit `UnsignedByteType` display target and `deband` is enabled (never on `HalfFloatType` linear HDR outputs).
  - Strictly clamp `c.rgb = clamp(c.rgb + dither * a, 0.0, a)` after premultiplication (matching the existing safeguard in `uiSdfShader.ts:347` and preventing the `rgb > alpha` premultiplied corruption on transparent spatial targets).
  - Expose an opt-out flag (`deband: false`) for exact-reference pixel tests that compare un-dithered flat colors at 0-LSB tolerance.

## Risks / Trade-offs

- **Specular AA shifting existing golden pixel tests on glossy curved spheres** → Tune default `specularAaVariance` (`0.15`) and `specularAaThreshold` (`0.18`) carefully; verify existing `pixels/` lit suites pass within tolerance and update only tests whose baseline had unfiltered aliasing, with explicit documentation.
- **Debanding adding ±1/255 LSB variation on 8-bit captures** → Keep `deband` toggleable so exact-color tests can opt out while smooth-gradient visual tests assert zero banding and `0 <= rgb <= alpha`.
- **Hashed alpha spatial noise without TAA** → Document `alphaMode: "hash"` as intended for distance-stable cutouts, foliage and MSAA-enabled views where order-independent depth writes outweigh fine stochastic grain; keep `"mask"` and `"blend"` intact for sharp UI/decals and smooth glass.
- **Normal-map/roughness sharing in glTF** → If multiple materials share one metallic-roughness image with _different_ normal maps, offline variance baking splits the roughness image per distinct `(normalImage, roughnessImage)` pair and reports any added bytes in build audits.

## Migration Plan

1. Add `alphaMode: "hash"` to `Surface3D` with schema migration, authoring docs (`bun run docs`), and `pick.ts` / `viewMaterials.ts` / shadow-pass propagation.
2. Wire shading-normal specular AA and horizon specular occlusion into built-in lit materials and `@spatial pbr` programs across `deviceGL.ts` and `deviceGPU.ts`, controlled by `QualityTier` policy.
3. Add deterministic premultiplied-safe 8-bit debanding dither to `deviceGL.ts` and `deviceGPU.ts` encode passes with explicit diagnostic opt-out.
4. Add opt-in offline normal-variance roughness mipmap prefiltering in `@takten/media` alongside linear-space color mipmap generation.
5. Qualify all four features across WebGL2 and WebGPU pixel oracle suites (normal-mapped roll/orbit stability, horizon grazing test, intersecting hashed foliage + picking, and 8-bit fog/sky debanding + premultiplied alpha bounds).
