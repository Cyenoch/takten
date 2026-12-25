# Proposal

## Why

Receding 3D surfaces such as terrain, floors and textured props currently sample with default `anisotropy = 1`, and default clamped `Surface3D` bindings omit mipmap generation entirely. Even when a project enables `@takten/media/textures` ASTC compression, the 3D pipeline still decodes standalone textures into uncompressed RGBA render targets and loads 3D model images solely as PNG or JPEG, forfeiting GPU memory savings on web and mini-game devices. Meanwhile, managed `@spatial` shaders lack explicit-gradient sampling (`textureSampleGrad` / `mapGrad`), making branch-safe or multi-tap filtering prone to mipmap seams and WebGPU uniformity failures.

To unlock crisp grazing-angle sampling and aggressive mobile 3D VRAM reduction (down to 8×8–12×12 ASTC blocks without shipping a runtime transcoder), Takten needs hardware anisotropic filtering across WebGL2 and WebGPU, explicit-gradient shader primitives, pre-baked multi-mip native ASTC pass-through in 3D, and an opt-in mipmap- and anisotropy-aware GPU block-edge deblocking path verified against deterministic per-mip block-grid pixel oracles.

## What Changes

- Enable hardware anisotropic filtering and linear mipmap generation across 3D surfaces and model textures on both WebGL2 (`EXT_texture_filter_anisotropic`, including custom `WebGLSampler` bindings) and WebGPU (`GPUSamplerDescriptor.maxAnisotropy`), bounded by `GpuCaps`, `QualityTier` budgets and linear-filter eligibility rules so nearest-sampled voxel atlases remain unaffected.
- Extend the managed cross-backend shader compiler (`@takten/build`) with explicit-gradient sampling (`textureSampleGrad` / `mapGrad`), fix `textureSampleLevel` on `uMap` so explicit LOD arguments are preserved, and provide `highp`-safe helpers for 2×2 UV Jacobian singular-value footprints, anisotropic mip LOD estimation and exact non-power-of-two (NPOT) mip dimensions.
- Extend `@takten/media/textures`, `@takten/media/models` and `@takten/render-pixi` to produce, validate, audit and directly upload pre-baked multi-mip ASTC textures (`4x4` through `12x12`) into Three.js `CompressedTexture` objects with linear-space color mipmap downsampling and declared PNG/JPEG fallbacks, bypassing uncompressed RGBA render-target conversion in 3D.
- Add opt-in mipmap- and anisotropy-aware GPU deblocking for large-block ASTC (`>= 6x6`) supporting both trilinear-only (`aniso = 1`) and hardware anisotropic (`aniso > 1`) sampling via `textureGrad` / `textureSampleGrad`, interior early-out skipping, and a diagnostic inspection mode with instant on/off toggle and amplified absolute-difference visualization (`abs(on - off) * gain`), qualified by a synthetic per-mip block-checkerboard GPU pixel oracle.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Specify 3D linear mipmapping and quality-bounded hardware anisotropic filtering, native GPU compressed multi-mip ASTC sampling in 3D, opt-in mipmap- and anisotropy-aware block-edge deblocking, and diagnostic A/B and amplified-difference inspection.
- `system-rendering-shaders` — Add cross-backend explicit-gradient sampling (`textureSampleGrad` / `mapGrad`), preserve explicit LOD in `textureSampleLevel` for `uMap`, and define `highp`-safe Jacobian singular-value footprint and NPOT mip-dimension primitives.
- `module-content-assets` — Support deterministic pre-baked multi-mip ASTC encoding (`4x4` through `12x12`) with linear-space downsampling for 3D surfaces and model images, declared fallbacks and compressed mip-chain GPU residency accounting.
- `module-build-packaging` — Audit multi-mip compressed ASTC payloads, decoded/GPU byte totals and fallback presence per target without bundling a runtime transcoder.

## Impact

Extends `@takten/render` (`GpuCaps`, `QualityTier`, shader descriptors), `@takten/graphics3d` (`Surface3D` filtering/deblock fields and authoring metadata), `@takten/build` (shader checker/emitter and target budget auditor), `@takten/media` (`textures` and `models` multi-mip ASTC encoding) and `@takten/render-pixi` (`device.ts`, `deviceGL.ts`, `deviceGPU.ts`, `modelLoader.ts`, `measure.ts`, `astc.ts` and `pixels/` verification suites). Remains opt-in for ASTC compression and deblocking; 2D-only games and uncompressed assets incur zero extra runtime bytes or fragment cost.

## Non-Goals

Shipping a runtime universal texture transcoder (WASM or JS) inside games, applying multi-tap deblocking to 2D sprite atlases or numeric data maps (normal, roughness, LUT), or changing simulation Arena layout or step hashes.
