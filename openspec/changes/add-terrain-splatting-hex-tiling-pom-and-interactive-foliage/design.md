# Design: Terrain Splatting, Hex-Tiling, POM, and Interactive Foliage

## Context

`optimize-spatial-picking-culling-and-terrain-lod` adds analytic tangents and seamless CDLOD morphing to `Terrain3D`, yet `Terrain3D` remains bound to a single repeating `Surface3D` material, large flat meshes suffer tiling repetition, relief stops at normal maps, and there is no first-class instanced vegetation + wind/bend pipeline.

## Goals / Non-Goals

- **Goals**:
  - Enable 4–8 layer height-blended `TerrainSurface3D` with automatic triplanar cliffs and depth-based prop blending.
  - Provide zero-precomputation 3-tap hexagonal stochastic tiling (Mikkelsen 2022) with `textureGrad` mip continuity and rotated normals, plus micro-detail overlays.
  - Provide bounded binary-refined POM with self-shadowing on `medium`/`high` tiers.
  - Provide deterministic seeded `Foliage3D` instancing + `WindField3D` + rolling world-space actor bend map synchronized across color, shadow, and pick passes.
- **Non-Goals**:
  - Destructible terrain voxel sculpting or per-blade physical simulation.

## Architecture & Decisions

### Linear material layers for spatial shaders

The shared spatial shader contract exposes a linear layer input and an explicit-gradient sample. A material supplies its texture once through the managed uniform writer. Layers keep separate mip chains and repeat independently. This lets the same draw combine a clamped landscape mask, repeating detail and authored tangent normals at different metre scales. Packing linear material channels preserves a single texture binding even when the shader chooses different layers on either side of a path.

The renderer owns decoding, filtering, device recovery, residency and release. The engine compiler checks material channel access and emits equivalent WebGL2 and WebGPU samples. The game selects biome weights, colour, relief scale and wear. In particular, albedo transfer functions or alpha association would corrupt signed normal coordinates and roughness. A repeated subregion of a conventional atlas would also mix neighbouring tiles during minification.

### Straight sRGB maps with an independent fourth channel

An authored `*.srgba.png` is a single rectangular RGBA8 image. The build keeps the same lossless path as `*.layers.png` and writes bottom-up rows for spatial UVs. Native sRGB texture storage decodes the first three channels for filtering and keeps alpha linear. This preserves dark mask values and independent visibility data. Premultiplying into an eight-bit intermediate would discard RGB precision where visibility is low.

The material binds the asset through the existing `map` input alongside `detail` and `layers`. Sampler views share one upload and mip chain while retaining their own wrap modes, UV transforms and quality settings. The source owns the pixels for device recovery. Release and hot reload retire the corresponding native storage.

### 1. Multi-Layer Height-Blended `TerrainSurface3D` & Triplanar Cliffs

- Define `TerrainSurface3D` in `packages/features/graphics3d/src/components.ts`:
  - Up to 4 layers on `low`/`medium` (1 RGBA splat weight map), up to 8 layers on `high` (2 RGBA splat weight maps).
  - Pack layer albedo+height into `RGBA` `DataArrayTexture` (WebGL2 `sampler2DArray` / WebGPU `texture_2d_array<f32>` — **only 2 texture units total for all 8 layers**: array 0 = Albedo+Height, array 1 = NormalXY+Roughness+AO, preserving mobile WebGL2 16-sampler limits!).
  - **Height-blending operator** (sharp crevices without alpha mush):
    `float h_i = height_i + weight_i; float maxH = max_all(h_i) - blendSharpness;`
    `w_i = max(h_i - maxH, 0.0);` normalized by `sum(w_i)`.
  - **Triplanar cliffs**: compute `triWeight = pow(abs(worldNormal), triplanarSharpness)` normalized; trigger triplanar blend smoothly when `1.0 - worldNormal.y > slopeThreshold`. Reorient X/Y/Z tangent normal maps via sign-corrected Whiteout blending (`nX = vec3(tnX.xy + N.zy, abs(tnX.z) * N.x)` etc.) so `-X`/`-Z` cliffs never invert lighting.
  - **Terrain-prop contact blending**: optional material flag on props (`terrainBlendRange > 0`) that reads single-pass terrain depth / heightfield elevation near the contact seam and smoothly blends rock/stump base albedo+normal into the ground over `[0, terrainBlendRange]`.

### 2. Stochastic Hex-Tiling (Mikkelsen 2022) & Micro-Detail Maps

- Opt-in on `Surface3D` / `TerrainSurface3D`: `hexTiling: bool(false)`, `hexScale: f32(1)`, `hexRotation: f32(1)`, `detailMap`, `detailNormalMap`, `detailScale`, `detailFadeEnd`.
- In `precision highp float;`:
  - Skew UV onto simplex/triangular lattice -> obtain 3 enclosing hex vertex IDs `(v1, v2, v3)` and barycentric weights `(w1, w2, w3)`.
  - Hash each vertex ID deterministically (integer bit-mix hash, NO `sin()` hash which diverges across mobile GPUs!) into random UV offset + rotation angle `theta_i`.
  - Rotate screen-space UV derivatives `(dUVdx, dUVdy)` by `R(theta_i)` and call `textureGrad(tex, uv_i, dUVdx_i, dUVdy_i)` so hardware mip and anisotropic filtering remain 100% seamless across hex cell edges!
  - Apply contrast-preserving power-weighted blending (`pow(w_i, contrast)` normalized) and rotate each normal tap back by `R(-theta_i)` before combining.

### 3. Parallax Occlusion Mapping (POM)

- Opt-in on `Surface3D`: `heightMap: u32(0)` (linear `"data"` role), `parallaxScale: f32(0)`, `parallaxSteps: u8(16)`, `parallaxSelfShadow: bool(false)`.
- Active on `medium` (max 12 linear steps + 3 binary steps) and `high` (max 24 linear steps + 4 binary steps); bypassed cleanly on `low`.
- Clamp view ray slope in tangent space (`vec2 P = viewDirTS.xy / max(viewDirTS.z, 0.25) * parallaxScale`), scale step count linearly between `[minSteps, maxSteps]` by `1.0 - abs(viewDirTS.z)`, march until ray height drops below sampled `heightMap`, run 3–4 binary-search refinement steps, and optionally march 4 short steps toward tangent-space primary directional light for crisp crevice self-shadowing.

### 4. Deterministic `Foliage3D`, `WindField3D` & Interactive Actor Bend Map

- **Deterministic scatter**: Given `(seed, density, minSlope, maxSlope, minHeight, maxHeight, bounds)` and `Terrain3D` heightfield, generate per-chunk instance transforms (`Float32Array` matrices + per-instance random phase/tint) using `@takten/math` deterministic RNG + Halton/stratified jittered grid — bit-identical across runs and platforms, cached per chunk with distance culling and `alphaHash` / height-scale shrink near `far` distance so grass fades smoothly without popping!
- **GPU Wind Field (`WindField3D`)**: Global uniform parameters `(direction, speed, gustFrequency, gustStrength, flutterStrength)` evaluated in vertex shader using smooth multi-frequency trigonometric gusts (strictly presentation time, scaled by vertex `color.r` or `uv.y^2` stiffness weight so roots stay pinned to terrain!).
- **Rolling World-Space Actor Bend Map**:
  - Single camera-centered toroidal/snapped `RG16F` (or `RG8` normalized) `256 x 256` render target covering e.g. `48 m x 48 m` around the active camera.
  - Each presentation frame: decay previous bend map slightly toward neutral `(0, 0)` (smooth spring-back recovery) and splat moving actors' (`FoliageBender3D` or tagged character capsules) radial push vectors `(dx, dz)` into the map.
  - Foliage vertex shaders sample the bend map at world `(x, z)` and bend blade tips away from the actor while preserving blade arc length (`y -= 0.5 * dot(bend, bend)` so flattened grass doesn't stretch artificially!).
  - Inject identical wind + bend displacement into `customDepthMaterial` (shadows) and pick proxy shaders!

## Risks / Trade-offs

- **WebGL2 `sampler2DArray` vs texture count**: Packing 8 terrain layers into 2 `DataArrayTexture`s consumes only 2 fragment texture units out of WebGL2's 16-unit mobile cap, leaving ample room for shadow atlas, IBL, decals, and GTAO/SSR!
- **Deterministic hex hash across GPUs**: Never use `fract(sin(dot(...)) * 43758.5453)` in hex-tiling (GPU `sin` precision varies across Apple/Qualcomm/NVIDIA); use pure integer PCG/xxHash bit-mixing in `highp uint` so hex patterns are identical across every device.
