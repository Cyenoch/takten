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
  - `splatMap` and `splatMap2` read the straight bytes of a `*.srgba.png` as four linear RGBA8 weights. Zero alpha leaves the other three weights intact. Each image used for both paint and weights has separate sRGB and linear storage so filtering and mip generation use the correct transfer function.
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

### 4. Deterministic vegetation and interaction

`@takten/procgen` produces surface placements. `Foliage3D` selects and animates the original model slot. `FoliageBender3D` supplies a contact radius and strength at a displayed transform. `setFoliageWind3D` publishes the weather sample and the ground height under the camera target. Wind and contact affect presentation only.

## Risks / Trade-offs

- **WebGL2 `sampler2DArray` vs texture count**: Packing 8 terrain layers into 2 `DataArrayTexture`s consumes only 2 fragment texture units out of WebGL2's 16-unit mobile cap, leaving ample room for shadow atlas, IBL, decals, and GTAO/SSR!
- **Deterministic hex hash across GPUs**: Never use `fract(sin(dot(...)) * 43758.5453)` in hex-tiling (GPU `sin` precision varies across Apple/Qualcomm/NVIDIA); use pure integer PCG/xxHash bit-mixing in `highp uint` so hex patterns are identical across every device.

## Landscape integration

### Source data and placement

`scatterSurface` uses the existing `scatterPoints` lattice and samples the exact heightfield triangles or a project-provided surface. The normal sets the local up vector. Independent random channels control density, yaw and scale. The lattice is keyed by seed and world cell. Scaling or rejecting a candidate must depend on that candidate, so changing a density mask leaves other chunks and plants in place. Keep the same coordinates when restarting a level or visiting chunks in another order. Bake the placements of static details into ordinary glTF instances. The renderer consumes authored and generated instances through the same draw path.

Three r188's MeshSurfaceSampler supports face weights and a seeded random callback. It samples a distribution over all triangles in one mesh. Changing the partition changes that distribution. The existing procgen lattice also handles half-open regions and exclusion distances across chunk boundaries. Use the latter for landscape detail. Retain Three's InstancedMesh for submission. The separate native backend reads the same glTF transforms.

Terrain authoring supplies a base map, brush colors and linear layers. Preserve low-frequency ground and route colors. Calculate local material weights from paint, elevation, slope and authored relief. Renormalize active weights with a defined base for an empty mask. Use the managed compiler for shared gradient-preserving stochastic samples on WebGL2, WebGPU and native. Mesh density, physics height and brush resolution are independent of texture frequency.

### Wind and bend state

The shared weather contract owns direction, speed, gust and presentation seconds. A presentation drawable opts in by glTF material slot. Read the optional `_TAKTEN_FOLIAGE` stream in local metres before instance translation. It stores height above each individual root, including zero for rigid vertices. Otherwise subtract `rootY` from local Y. Square the clamped relative height to keep lower stems stiff. For short ground cover, fade the tip toward the ground over the authored camera distance interval. Authors can pin a solid atlas swatch. Deform in world space after applying instance and parent poses. Expand bounds for the worst case. A spatially varying gust animates crowns while a signed field bends low foliage. Resolve the displaced tip height from the remaining squared length so the root stays fixed and the tip stays within reach.

Maintain a snapped 48 m square for each camera world, entity and seat. Center it where the camera ray intersects the chosen ground height, using the eye position if that intersection lies behind the camera or beyond its far plane. Quantize signed vectors to a 256 × 256 RG8 image, zero at (128, 128). Update only occupied cells and new contacts. Keep the strongest radial push at each cell and decay its stored value exponentially. Native frame storage includes just the occupied rows with a one-texel filtering margin. Web uploads an active field once per revision and uses a neutral texel when empty. Sample with clamp-to-edge bilinear filtering inside the square. Outside the square, return neutral. Move history by whole texels, decay with advancing wind time, and clear it when the scene or timeline is replaced. Paused pictures preserve their field. Native and browser WebGPU share the WGSL displacement function. Color, depth, directional and local shadows, selection and outline masks use the same sampled data. Keep resources scoped to the view, device and published picture that owns them.

### Rigid level transitions

The existing range decides when a finer mesh becomes mandatory. With a positive `transition` fraction, start refining in the preceding distance or pixel-error band. The larger demand wins. This continuous mode has one value at each position in both directions. At zero, keep the discrete residence and hysteresis policy. Retain the entire base until finer data is ready. Inside the band, give opaque and masked levels complementary samples of the same 8 × 8 ordered mask in top-left raster coordinates. Use the actual target height on WebGL2, including shadow targets. A one-pixel pick adds the displayed pixel offset. Render an invariant blended surface once. Skip redundant endpoints. Preserve entity ownership through all draws. Never reuse a static caster record after its deformation or coverage changes.

Three r188 supports distance transitions and dither in its node renderer. Its switch uses pivot distance and camera zoom. Use the engine's range path for projected geometry error, asynchronous refinement and per-view history on all three backends. Browser pick snapshots preserve the coverage used for the displayed frame. Orthographic scale is constant across a large box even when an off-axis corner crosses the near plane. Only perspective projection requires an exact level for that crossing.

For a 9 × 9 hemispherical proxy, 40 views of trees and shrubs gave a mean silhouette intersection over union of 0.67 for the nearest frame and 0.86 for three reprojected samples. A 9 × 9 array at 256 × 256 and eight bytes per texel requires 40.5 MiB per template before mipmaps. Padded alpha hulls reduced projected area by 19–33% at 50 degrees but multiplied triangle count by 3.5–4.4. Keep the authored cutouts and reduce solid geometry where the measured error allows it.

### Managed four-layer finish

The first landscape material uses one linear RGBA8 array with at least four square pages. Each stores biased tangent XY, height and roughness. The original base image retains its authored coordinate set, texture transform, brush color and tint. A project declares `// @spatial terrain` and supplies `terrainWeights(paint: vec3f, elevation: f32, slope: f32) -> vec4f`. The managed compiler injects the checked PBR entry points. A zero mask selects the first page. Positive weights limit the influence of relief, so a tall feature on an excluded page cannot leak into a different biome. Integer-hashed rotations apply to each tap and both gradients. Rotate normals back before averaging. Keep the painted base until the array arrives.

## Generated rigid model levels

A `.lod` model recipe names an asset-relative GLB, a positive mesh-local `error`, an optional retained triangle `ratio` (default 0.5), and an optional `scene`. Store it next to the GLB. The model importer uses the exact placement’s captured target bytes and emits an independent descriptor with private resources. The cache includes the effective source, normalized settings and compiler versions. A change to the referenced GLB invalidates prewarmed variants too. `VisibilityRange3D.base` accepts the generated model or a separately authored asset. `Model3D.source` remains the exact geometry for inspection.

The [glTF Transform simplify transform](https://github.com/donmccurdy/glTF-Transform/blob/v4.5.1/packages/functions/src/simplify.ts) uses position error and may remove primitives. Use [meshoptimizer 1.1.1](https://github.com/zeux/meshoptimizer/commit/b22872835dbabc56a6e4a366ea9917f62b7daf1a) directly at build time to weight vertex attributes and lock open borders, texture seams and zero-height foliage anchors. Keep blended primitives and named index ranges intact. When a masked primitive contains a single-sample branch and textured cutouts, keep the cutout triangles in order and simplify only constant-UV faces with uniform vertex alpha. Retain all attributes of surviving vertices.

Use [glTF Transform 4.5.1](https://github.com/donmccurdy/glTF-Transform/tree/v4.5.1/packages/functions/src) to copy only the selected scene and its reachable resources. Assign selectors and stable node bindings from the source so omitted scenes cannot renumber a retained binding. Compact a reduced primitive when independent streams save more bytes than duplicating shared attributes would cost. Keep the original placement, instance, material and part bindings.

The search estimate guides reduction. Certify `deviation` in model metres against the actual published positions in both directions, pairing each generated primitive and instance with its source. An unrelated nearby surface cannot cover a missing branch. Reject alpha overrides on reduced slots and selected scenes that save no triangles. Keep authored alternatives free to regroup primitives within a material slot.

Compare close, high and grazing views of repeated vegetation. Measure coverage, overdraw, draw and triangle counts, model bytes and simultaneous residency. Evaluate octahedral impostors against geometric detail with matched angles, including inter-view silhouette changes and texture storage. Evaluate tight cutout geometry with padding for filtered texels and intact seams across folded cards.
