# Design

## Context

See `proposal.md` for motivation. Today:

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
- Altering ECS simulation layout, fixed-step execution or replay hashes.

## Decisions

### Package ownership and runtime boundaries

- `@takten/render` owns `GpuCaps.maxAnisotropy`, `QualityTier` anisotropy and deblocking policy flags, and the `SpatialRender` diagnostic deblocking inspection toggle.
- `@takten/graphics3d` owns `Surface3D` opt-in filtering/deblocking fields (`anisotropy`, `deblock`) and authoring metadata with schema migration.
- `@takten/build` owns managed shader checking/emission (`mapGrad`, `textureSampleGrad`, `textureSampleLevel` fix, Jacobian footprint helpers) and target budget audits (`targetAudit.ts`) for multi-mip ASTC files.
- `@takten/media` owns offline linear-space mipmap generation and deterministic multi-mip ASTC encoding (`4x4`–`12x12`) in `@takten/media/textures` and model-image variant integration in `@takten/media/models`.
- `@takten/render-pixi` owns runtime multi-mip ASTC container decoding, direct Three.js `CompressedTexture` upload, WebGL2/WebGPU sampler anisotropy wiring, GPU deblocking shader injection, residency measurement (`measure.ts`) and pixel oracle checks (`pixels/`).
- Effect 4.2.0 remains limited to asset/device setup and lifetime scopes; per-frame rendering and shader math stay synchronous and Effect-free. Runtime packages remain free of Bun/Node APIs (`tsconfig.games.json`).

### Hardware anisotropy and WebGL2/WebGPU filter parity

- `gpuCaps()` queries `EXT_texture_filter_anisotropic` (`MAX_TEXTURE_MAX_ANISOTROPY_EXT`, defaulting to `1` when absent) on WebGL2 and reports `16` on WebGPU.
- Quality tiers cap default spatial anisotropy at `low: 1`, `medium: 4`, `high: 8`, clamped to `min(requested, caps.maxAnisotropy)`.
- WebGPU mandates `magFilter === "linear" && minFilter === "linear" && mipmapFilter === "linear"` whenever `maxAnisotropy > 1`. Enforce the identical eligibility rule in `device.ts`, `modelLoader.ts` and `deviceGL.ts#bindSampler()`: any nearest-filtered or non-mipmapped texture forces `anisotropy = 1`.
- Standalone linear `Surface3D` textures in `device.ts#createSample()` enable `generateMipmaps: true` and `LinearMipmapLinearFilter` by default (even with default `clamp` wrap and unit UV scale) unless the source texture uses nearest filtering or is a per-frame dynamic render target where mip regeneration is explicitly disabled.

### Multi-mip ASTC container and direct 3D GPU upload

- Keep offline encoding strictly on `@gpu-tex-enc/astc` (`astcenc`) with zero runtime transcoder in game bundles.
- Extend the `.astc` binary artifact with a versioned multi-mip envelope (magic, version, blockWidth, blockHeight, colorSpace flag, baseWidth, baseHeight, mipCount, followed by tight per-level block payloads from level `0` to `mipCount - 1` computed with `max(1, dim >> level)`), keeping existing single-level `.astc` magic (`0x5ca1ab13`) readable for 2D atlases and backward-safe tooling.
- Alternative considered: full KTX2 parser/writer with supercompression and transcoding. Rejected because games only need deterministic zlib-compressed pre-baked ASTC mip chains with existing `fflate/browser` decompression; a compact validated multi-mip header keeps runtime decoder size under 1 KB while honoring exact OpenGL/KTX2 NPOT mip sizing.
- Offline color mipmaps are generated by converting sRGB pixels to linear float, applying box/Kaiser-filtered downsampling per NPOT mip dimension (`max(1, prev >> 1)`), and converting back to sRGB (or linear premultiplied where required) before invoking `astcenc` (`-cs` for 3D sRGB color maps, `-cl` for linear maps) per level.
- In `@takten/render-pixi`, standalone 3D textures and `modelLoader.ts` image resources check `readsAstc` and `platform.compressedTexture` before decoding fallback PNG/JPEG. When present, construct a Three.js `CompressedTexture` with the exact `RGBA_ASTC_<Bw>x<Bh>_Format` and `SRGBColorSpace` (color role) or `NoColorSpace` (linear role), `generateMipmaps = false`, `minFilter = LinearMipmapLinearFilter` and `anisotropy = effectiveAniso`, bypassing `device.ts#convert()` completely so compressed VRAM savings survive into 3D.
- `measure.ts` computes compressed texture byte totals by summing `ceil(w / bw) * ceil(h / bh) * 16` across all levels in `texture.mipmaps`.

### Explicit-gradient shader primitives and `highp` Jacobian singular values

- Add `mapGrad(uv, ddx, ddy)` and `textureSampleGrad(tex, samp, uv, ddx, ddy)` to `packages/tools/build/src/shaders/{check,emit}.ts`.
  - Checker allows `mapGrad` / `textureSampleGrad` inside `nonUniformDepth > 0` branches and loops (unlike implicit-derivative `textureSample`), while continuing to require `dFdx`/`dFdy`/`dpdx`/`dpdy` calls themselves to stay in uniform control flow.
  - Emitter lowers `textureSampleGrad` / `mapGrad` to GLSL `textureGrad(sampler, uv, ddx, ddy)` and WGSL `textureSampleGrad(tex, samp, uv, ddx, ddy)`. Because spatial GLSL already negates emitted `dFdy` calls (`emit.ts:503`), gradients computed with `dFdx`/`dFdy` match WGSL `dpdx`/`dpdy` sign conventions automatically.
  - Fix `emit.ts:430-431` so `textureSampleLevel(uMap, uMapSampler, uv, lod)` emits `textureLod(tkMap, uv, lod)` / `textureSampleLevel(tkMap, tkMapSampler, uv, lod)` instead of dropping `lod`.
- Rotation-invariant 2×2 UV Jacobian singular-value helper (strictly `highp` to satisfy the mobile ANGLE-Metal `fp16` guard):
  - Scale screen derivatives into base-mip texels: `jx = dUVdx * baseSize`, `jy = dUVdy * baseSize`.
  - Guard against squaring overflow on 2048px+ grazing surfaces by normalizing by `scale = max(max(abs(jx.x), abs(jx.y)), max(abs(jy.x), abs(jy.y)))`. If `scale <= 1e-8`, return `(pMax = 0, pMin = 0)`.
  - Compute normalized Gram entries `E = dot(nx, nx)`, `G = dot(ny, ny)`, `F = dot(nx, ny)`, discriminant `D = sqrt((E - G) * (E - G) + 4.0 * F * F)`, major squared singular value `lMax = 0.5 * (E + G + D)`, `pMax = sqrt(lMax) * scale`, and cancellation-free minor singular value `pMin = abs(nx.x * ny.y - nx.y * ny.x) / max(sqrt(lMax), 1e-6) * scale`.
  - Hardware anisotropic scale factor: `rho = max(pMin, pMax / maxAniso)` (collapses smoothly to isotropic `pMax` when `maxAniso == 1.0`), continuous LOD `lod = clamp(log2(max(rho, 1.0)), 0.0, maxMip)`.
  - Exact NPOT mip dimensions at integer level `L`: `ivec2 mipDim = max(ivec2(1), baseDim >> L)`.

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
3. Add versioned `Surface3D` fields (`anisotropy`, `deblock`) with backward-compatible defaults (`0` = tier default, `false` = off) and regenerate authoring docs (`bun run docs`).
4. Extend `@takten/media/textures` and `@takten/media/models` for opt-in `mipmaps: true` multi-mip ASTC (`4x4`–`12x12`), wire direct `CompressedTexture` upload in `@takten/render-pixi`, and enable `targetAudit` multi-mip accounting.
5. Land GPU deblocking + diagnostic diff mode + synthetic `12x12` checkerboard pixel oracle across WebGL2 and WebGPU.
