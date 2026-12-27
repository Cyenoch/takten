# Design

## Context

See `proposal.md` for motivation. Before this change:

- `@takten/render-pixi` probes `readsAstc` in `packages/backends/render-pixi/src/device.ts` and `packages/backends/render-pixi/src/gpuDevice.ts`, but `packages/backends/render-pixi/src/gpuCaps.ts` does not probe `EXT_texture_filter_anisotropic` and no 3D texture sets `anisotropy > 1`.
- `packages/backends/render-pixi/src/three/device.ts` only enables `generateMipmaps: true` when `sampling` is non-default, and converts every Pixi texture (including `CompressedSource`) into an uncompressed RGBA `RenderTarget` via `convert()`.
- `packages/backends/render-pixi/src/three/deviceGL.ts` creates manual `WebGLSampler` handles in `bindSampler()` without setting `TEXTURE_MAX_ANISOTROPY_EXT`.
- `packages/backends/render-pixi/src/three/modelLoader.ts` only decodes PNG/JPEG via `files.loadImage`.
- `packages/tools/media/src/textures/astc.ts` encodes single-level premultiplied `.astc` (`4x4`–`8x8`) via `@gpu-tex-enc/astc` (`astcenc`), and `packages/backends/render-pixi/src/astc.ts` reads single-level `.astc` only.
- Installed Three.js `0.188.0` natively supports `CompressedTexture`, every ASTC format from `RGBA_ASTC_4x4_Format` through `RGBA_ASTC_12x12_Format` (both linear and sRGB transfer), and WebGPU `maxAnisotropy` gated on all-linear filter modes (`WebGPUTextureUtils.js`).
- Managed shaders (`packages/tools/build/src/shaders/check.ts` and `packages/tools/build/src/shaders/emit.ts`) support `dFdx`/`dFdy`, `textureSample` and `textureSampleLevel`, while internal decal shaders (`packages/backends/render-pixi/src/three/decals.ts`, `packages/backends/render-pixi/src/three/deviceGPU.ts`) already rely on `textureGrad` / `textureSampleGrad`.

## Goals / Non-Goals

**Goals:**

- Deliver consistent hardware anisotropic filtering and linear mipmap policy across WebGL2 and WebGPU 3D paths with zero validation errors and crisp nearest-filtered voxel textures.
- Expose explicit-gradient sampling and `highp`-safe Jacobian footprint math in managed spatial shaders.
- Pass pre-baked multi-mip ASTC textures straight to Three.js `CompressedTexture` on both standalone 3D surfaces and glTF model bindings without shipping any runtime transcoder.
- Provide opt-in mipmap- and anisotropy-aware GPU deblocking for large ASTC blocks (`6x6`–`12x12`) with deterministic synthetic per-mip checkerboard and amplified-difference (`abs(on - off) * 8`) verification.

**Non-Goals:**

- Shipping a runtime WASM/JS texture transcoder.
- Deblocking 2D sprite atlases, UI textures, LUTs or numeric data maps.
- Using presentation quality or device probes to mutate fixed-step simulation state.

## Decisions

### Package ownership and runtime boundaries

- `@takten/render` owns `GpuCaps.maxAnisotropy`, `QualityTier` anisotropy and deblocking policy flags, and the `SpatialRender` diagnostic deblocking inspection toggle.
- `@takten/graphics3d` owns `Surface3D` opt-in filtering/deblocking fields (`anisotropy`, `deblock`) and authoring metadata with schema migration.
- `@takten/build` owns managed shader checking/emission (`mapGrad`, `textureSampleGrad`, `textureSampleLevel` fix, Jacobian footprint helpers) and target budget audits (`targetAudit.ts`) for multi-mip ASTC files.
- `@takten/media` owns offline linear-space mipmap generation and deterministic multi-mip ASTC encoding (`4x4`–`12x12`) in `@takten/media/textures` and model-image variant integration in `@takten/media/models`.
- `@takten/render-pixi` owns runtime multi-mip ASTC container decoding, direct Three.js `CompressedTexture` upload, WebGL2/WebGPU sampler anisotropy wiring, GPU deblocking shader injection, residency measurement (`measure.ts`) and pixel oracle checks (`pixels/`).
- Effect 4.2.0 remains limited to asset/device setup and lifetime scopes; per-frame rendering and shader math stay synchronous and Effect-free. Runtime packages remain free of Bun/Node APIs (`tsconfig.games.json`).

### Hardware anisotropy and WebGL2/WebGPU filter parity

- On WebGL2, `gpuCaps()` queries [EXT_texture_filter_anisotropic](https://registry.khronos.org/webgl/extensions/EXT_texture_filter_anisotropic/), reads `MAX_TEXTURE_MAX_ANISOTROPY_EXT` and falls back to one. WebGPU exposes a [sampler request](https://www.w3.org/TR/webgpu/#dom-gpusamplerdescriptor-maxanisotropy) that the implementation may clamp. Takten uses 16 as the request ceiling.
- Version 3 of `Surface3D` adds `anisotropy`, an integer from 0 to 16. Zero follows the tier. Positive values cap the result at `min(requested, tierLimit, caps.maxAnisotropy)`. The tier limits are 1, 4 and 8 for low, medium and high. The version 2 migration leaves omitted values at zero. Check deterministic replay within one build because the new field changes the component layout.
- WebGPU requires linear magnification, minification and mip interpolation for anisotropy above one. Use the same eligibility rule on WebGL2. PixiJS 8.23.0 stores these independently in `TextureSource.style`. Read them without changing the source. Preserve nearest magnification and minification, and use `LinearMipmapNearestFilter` for linear images with nearest mip selection. Static linear images get isolated mips after region expansion and color conversion. Live camera and dynamic canvas textures opt into mip generation with non-default sampling.
- Reuse conversions by source region, transfer role and mip allocation. Separate the texture owner from sampler views for UV transforms, wrapping and anisotropy. Count actual mip bytes once, pin a frozen reader's own version and view, and release transformed-only conversions when the last view retires. A default conversion lives with its producer. Keep mipmapped and single-level model storage distinct because the Three r188 WebGPU sampler does not constrain a nearest-only glTF texture to level zero when sharing a full mip chain.
- `modelLoader.ts` preserves explicit glTF filters and defaults to trilinear sampling. Group equivalent bindings by physical texture, UV channel and transform, wrapping and filters. At staging and on tier changes, select an immutable `ExternalTexture` view per effective limit. Three r188 binds GL external textures through `WebGLState.bindTexture`. Set `TEXTURE_MAX_ANISOTROPY_EXT` on the independent GL sampler only when supported. On WebGPU, r188 `WebGPUTextureUtils.updateSampler` includes anisotropy in its sampler key.
- Allocate all replacement views before switching live material slots. Track the source material version in the `SurfaceOverride3D` clone cache. A frozen picture pins the same sampler view used for its color pass and retains the model that owns the physical image. Returning to that limit reuses the pinned view. Release a superseded view after the last reader exits.
- For perspective views, estimate center texels per pixel as `max(imageWidth, 2 * imageHeight) / (π * min(width * projection[0], height * projection[5]))` using physical dimensions. Sample the equirectangular image in linear light at its base-two logarithm clamped to available mips. The explicit level avoids a derivative spike where longitude wraps. Clamp latitude, use level zero for magnified and orthographic views, and match the WebGL2 horizon blend. Sky and lighting can share one decoded panorama. Only lighting uses the PMREM cube and selects roughness per material.

### Managed material lifetime

- A writer exposes `isCurrent()` using the same ownership predicate that guards `set` and `commit`. Scene controllers can restore their texture bindings and animation time after timeline and device replacement without duplicating backend state. A rejected sample leaves a live writer valid. Releasing a superseded writer leaves the new binding intact.

### Independent detail texture for managed surfaces

- A single image cannot simultaneously supply independent weight and detail texels at different resolutions. The normal and emissive slots already have fixed lighting semantics. Expose one optional `detail` texture handle in the existing presentation writer. A reachable `detail(p)` or `detailGrad(p, dx, dy)` in any spatial entry adds a read. Use [implicit](https://www.w3.org/TR/WGSL/#texturesample) and [explicit](https://www.w3.org/TR/WGSL/#texturesamplegrad) gradient rules identical to `map` and `mapGrad`. Lower the calls directly to native samples so an ordinary local variable named `detail` remains valid.
- Reuse Three r188's per-uniform texture unit allocation in `WebGLUniforms.setValueT1`. On WebGPU pass `uniformTexture()` for the detail slot to `wgslFn`. In `src/nodes/accessors/TextureNode.js`, ordinary texture nodes share the initial image UUID. Sharing that node persisted after a later writer commit split two initially identical images. The independent uniform preserves both bindings through replacements.
- The existing device creates a repeat sampler on both axes, shares compatible color conversions and applies the surface anisotropy ceiling. The shader supplies the detail coordinates and gradients. The primary map keeps its own wrap and filtering. Omit the extra binding and texture lookup for programs without a reachable detail read.
- A successful commit retains omitted inputs for the next update. A missing required handle rejects the entire commit. Track named targets in the existing read list, report the offending input on a feedback edge and draw only when every required texture is ready. Reuse the existing sampler retirement and source invalidation paths.

### Multi-mip ASTC container and direct 3D GPU upload

- Keep offline encoding strictly on `@gpu-tex-enc/astc` (`astcenc`) with zero runtime transcoder in game bundles.
- Extend the `.astc` binary artifact with a versioned multi-mip envelope (magic, version, blockWidth, blockHeight, colorSpace flag, baseWidth, baseHeight, mipCount, followed by tight per-level block payloads from level `0` to `mipCount - 1` computed with `max(1, dim >> level)`), keeping existing single-level `.astc` magic (`0x5ca1ab13`) readable for 2D atlases and backward-safe tooling.
- Alternative considered: full KTX2 parser/writer with supercompression and transcoding. Rejected because games only need deterministic zlib-compressed pre-baked ASTC mip chains with existing `fflate/browser` decompression; a compact validated multi-mip header keeps runtime decoder size under 1 KB while honoring exact OpenGL/KTX2 NPOT mip sizing.
- Offline color mipmaps are generated by converting sRGB pixels to linear float, applying box/Kaiser-filtered downsampling per NPOT mip dimension (`max(1, prev >> 1)`), and converting back to sRGB (or linear premultiplied where required) before invoking `astcenc` (`-cs` for 3D sRGB color maps, `-cl` for linear maps) per level.
- In `@takten/render-pixi`, standalone 3D textures and `modelLoader.ts` image resources check `readsAstc` and `platform.compressedTexture` before decoding fallback PNG/JPEG. When present, construct a Three.js `CompressedTexture` with the exact `RGBA_ASTC_<Bw>x<Bh>_Format` and `SRGBColorSpace` (color role) or `NoColorSpace` (linear role), `generateMipmaps = false`, `minFilter = LinearMipmapLinearFilter` and `anisotropy = effectiveAniso`, bypassing `device.ts#convert()` completely so compressed VRAM savings survive into 3D.
- `measure.ts` computes compressed texture byte totals by summing `ceil(w / bw) * ceil(h / bh) * 16` across all levels in `texture.mipmaps`.

### Explicit-gradient shader primitives and `highp` Jacobian singular values

- Add `mapGrad(uv, ddx, ddy)` and `textureSampleGrad(tex, samp, uv, ddx, ddy)` to `packages/tools/build/src/shaders/{check,emit}.ts`.
  - Allow `mapGrad` / `textureSampleGrad` inside varying branches and loops. Require uniform control flow for implicit map reads and derivative calls, including short-circuit operands. A conditional return affects the rest of its function. A discard inside a helper also affects subsequent derivatives in callers under [GLSL ES 3.00 §6.4](https://registry.khronos.org/OpenGL/specs/es/3.0/GLSL_ES_Specification_3.00.pdf).
  - Emit GLSL `textureGrad` and WGSL [textureSampleGrad](https://www.w3.org/TR/WGSL/#texturesamplegrad). Pair `uMap` with `uMapSampler` and opaque capture `uTexture` with `uTextureSampler`. Spatial GLSL negates `dFdy` for top-left screen coordinates. For the GL capture, also flip the sampled coordinate and both gradient vectors' Y components.
  - Preserve `lod` in `textureSampleLevel(uMap, uMapSampler, uv, lod)` via GLSL `textureLod` and WGSL `textureSampleLevel`. The single-level opaque capture uses level zero for `source`.
  - [WGSL function calls](https://www.w3.org/TR/WGSL/#function-calls) evaluate arguments once from left to right, including both values of [`select`](https://www.w3.org/TR/WGSL/#select-builtin). Preserve that order for implicit map reads, explicit levels and gradients. GLSL ES 3.00 §§5.11, 6.1.1 and 8.3 specify conditional evaluation for `?:`, eager function arguments and floating-point `mix` with a Boolean mask. Broadcast a scalar mask across floating vector lanes. For integer and Boolean results, emit the required typed overloads and select their already evaluated parameters. Keep module constants as constant expressions.
- Rotation-invariant 2×2 UV Jacobian singular-value helper (strictly `highp` to satisfy the mobile ANGLE-Metal `fp16` guard):
  - Scale screen derivatives into base-mip texels: `jx = dUVdx * baseSize`, `jy = dUVdy * baseSize`.
  - Guard against squaring overflow on 2048px+ grazing surfaces by normalizing by `scale = max(max(abs(jx.x), abs(jx.y)), max(abs(jy.x), abs(jy.y)))`. If `scale <= 1e-8`, return `(pMax = 0, pMin = 0)`.
  - Compute normalized Gram entries `E = dot(nx, nx)`, `G = dot(ny, ny)`, `F = dot(nx, ny)`, discriminant `D = sqrt((E - G) * (E - G) + 4.0 * F * F)`, major squared singular value `lMax = 0.5 * (E + G + D)`, `pMax = sqrt(lMax) * scale`, and `pMin = abs(nx.x * ny.y - nx.y * ny.x) / sqrt(lMax) * scale`. Normalization guarantees a unit-magnitude entry and thus a major singular value of at least one after the zero guard.
  - `uvFootprint(dx, dy, baseSize, maxAniso)` returns a `vec3<f32>` with `pMax`, `pMin` and estimated `rho = max(pMin, pMax / max(1.0, maxAniso))`. The caller can compute `lod = clamp(log2(max(rho, 1.0)), 0.0, maxMip)`. Hardware implementations can approximate the footprint differently.
  - `mapSize(level: i32)` queries the physical level-zero dimensions of the map, shifts by `clamp(level, 0, 30)`, floors each axis at one and returns `vec2<f32>`. Integer shifts handle odd dimensions exactly.

### Mipmap- and anisotropy-aware GPU deblocking & diagnostic verification

- Applies only when **all** conditions hold: (1) `Surface3D.deblock` (or material deblock flag) is enabled, (2) the bound GPU texture is an ASTC `CompressedTexture` with block width or height `>= 6`, (3) the binding is a color texture (never normal, roughness, metalness or LUT), and (4) the active quality tier permits deblocking (`medium`/`high`, or forced on by diagnostic inspection).
- Algorithm per fragment (`precision highp float;` / WGSL `f32`):
  1. Unconditionally compute `dUVdx = dFdx(uv)` and `dUVdy = dFdy(uv)` in uniform control flow and fetch center sample `center = textureGrad(tex, uv, dUVdx, dUVdy)`.
  2. Compute `(pMax, pMin)` via the normalized 2×2 Jacobian singular-value helper and `lod = clamp(log2(max(max(pMin, pMax / maxAniso), 1.0)), 0.0, maxMip)`.
  3. Split `L0 = int(floor(lod))`, `L1 = min(L0 + 1, int(maxMip))`, `frac = fract(lod)`.
  4. For a mip level `L`, compute `mipDim = vec2(max(ivec2(1), baseDim >> L))`. If `mipDim.x <= blockSize.x && mipDim.y <= blockSize.y`, block-edge weight is `0` (single block has no internal seams). Otherwise compute local block-coordinate distance to the nearest horizontal/vertical block seam in `mipDim` texel space and derive smooth 1-texel seam weights `(wx, wy)` that are identically `0` across block interiors.
  5. **Trilinear continuity**: in trilinear filtering (`LINEAR_MIPMAP_LINEAR`), evaluate edge weights at `L0` (weighted by `1 - frac`) and, when `frac > 0.001` and `L1 != L0`, at `L1` (weighted by `frac`). When total seam weight is `0` (roughly 69% of fragments on `12x12` blocks), **early-out** and return `center` with zero extra texture fetches (100% legal in WebGPU because gradients were computed in uniform control flow and neighbor taps use `textureSampleGrad`).
  6. For active seam fragments, sample axis-aligned neighbors (`±1 / mipDim`) using `textureGrad` / `textureSampleGrad` with the **unchanged** `(dUVdx, dUVdy)` so all taps share the exact same hardware trilinear and anisotropic footprint, and blend the 1D horizontal/vertical low-pass corrections by `(wx, wy)`.
- **Diagnostic inspection & synthetic pixel oracle**:
  - Add a presentation-only diagnostic mode (`off | on | split | diff`, configurable gain defaulting to `8.0`) that can toggle deblocking cleanly or output `vec4(abs(deblocked.rgb - center.rgb) * gain, 1.0)`.
  - Add a deterministic GPU pixel test suite in `packages/backends/render-pixi/pixels/` using a synthetic NPOT multi-mip texture whose every mip level `L` contains a crisp `12x12` (and `8x8`) block-aligned checkerboard in `max(1, base >> L)` texel space. Assert quantitatively across (a) trilinear-only (`aniso = 1`) mip transitions, (b) 8:1 grazing floor with `aniso = 8`, and (c) 45° diagonal yaw that block interiors remain invariant (`maxDiff < epsilon`) while every sampled mip level's block boundaries register sharp, grid-aligned `abs(on - off) * 8` responses on both WebGL2 and WebGPU.

## Risks / Trade-offs

- **5-tap fragment bandwidth on mobile tile GPUs** → Early-out skipping interior texels cuts average fetches by ~60–70% on `12x12` blocks; deblocking is strictly opt-in per surface and disabled by default on `low` quality tier.
- **Uncompressed fallback ships alongside ASTC** → Package size increases when both variants ship (already documented in `@takten/media/textures`); target audits report exact transfer vs GPU memory trade-offs per asset so teams enable ASTC selectively on high-VRAM 3D textures.
- **Mipmap generation cost for large dynamic render targets** → Skip default mipmap generation on per-frame dynamic render-target samples unless explicitly requested via `sampling`.
- **WebGL2 vs WebGPU anisotropic LOD hardware variance** → Vendors approximate `pMax / pMin` slightly differently in hardware; pixel oracle tolerances account for 1-texel seam transition widths while enforcing strict interior invariance and exact mip-level grid lock.

## Migration Plan

1. Add `maxAnisotropy` to `GpuCaps`, quality-tier anisotropy policy, and WebGL2/WebGPU sampler plumbing without changing existing scene schemas.
2. Add `mapGrad` / `textureSampleGrad` and `textureSampleLevel` fix in `@takten/build` shaders with unit and GPU parity tests.
3. Add `Surface3D.anisotropy` with a versioned default of zero and regenerate authoring docs (`bun run docs`). Invalidate the shader cache for the changed emitter.
4. Extend `@takten/media/textures` and `@takten/media/models` for opt-in `mipmaps: true` multi-mip ASTC (`4x4`–`12x12`), wire direct `CompressedTexture` upload in `@takten/render-pixi`, and enable `targetAudit` multi-mip accounting.
5. Introduce `Surface3D.deblock` with its own migration and default of false alongside GPU deblocking, diagnostic diff mode and synthetic checkerboard verification across WebGL2 and WebGPU.
