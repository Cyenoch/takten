# Design: Expanded glTF PBR Profile, Meshopt Pipeline, and Voxel Materials

## Context

Takten's model compiler (`packages/tools/media/src/models/compile.ts`, `profile.ts`), runtime model loader (`packages/backends/render-pixi/src/three/modelLoader.ts`), voxel exporter (`packages/tools/voxel/src/schema.ts`, `packages/tools/media/src/models/voxelGlb.ts`), and `Surface3D` component (`packages/features/graphics3d/src/components.ts`) currently omit four high-impact capabilities that installed dependencies already provide:

- `packages/backends/render-pixi/node_modules/three/examples/jsm/libs/` already bundles `meshopt_decoder.module.js`, `meshopt_simplifier.module.js`, and `mikktspace.module.js`.
- Three.js `0.188.0` `MeshPhysicalMaterial` already renders `ior`, `specularIntensity`/`specularColor`, `sheen`, `iridescence`, `anisotropy`, `transmission`, and `thickness`/`attenuationColor` natively on WebGL2 and WebGPU.
- `@gltf-transform/extensions@4.5.1` already exports every corresponding glTF extension class.

## Goals / Non-Goals

- **Goals**:
  - Shrink GLB geometry payload 3x–5x via deterministic offline quantization, vertex-cache optimization, and `EXT_meshopt_compression`.
  - Guarantee MikkTSpace-matched tangent frames for normal-mapped models without runtime `dFdx/dFdy` divergence.
  - Unlock full glTF 2.0 PBR extensions and missing `Surface3D` PBR map slots (`roughnessMap`, `metalnessMap`, `aoMap`, `lightMap`).
  - Upgrade `.voxel` palettes to optional PBR swatches and deterministic 8-neighbor baked corner AO.
- **Non-Goals**:
  - Draco decoding, automatic geometric LOD decimation (covered separately), or runtime screen-space refraction mip pyramids (covered in `add-transmission-pyramid-wboit-and-msaa-blend-preservation`).

## Architecture & Decisions

### 1. Offline Meshopt Compression & Quantization (`@takten/media/models`)

- Extend `packages/tools/media/src/models/profile.ts` `extensions` to include `KHRMeshQuantization` and `EXTMeshoptCompression`.
- In `compileModel`:
  - Optionally run deterministic vertex-cache / overdraw reordering, quantization (`KHR_mesh_quantization` — e.g., 14–16 bit normalized integer positions with exact scale/offset node transform or 16-bit half/snorm normals/tangents/UVs; skip position quantization on skinned meshes where bind-space error exceeds 0.1 mm), and `EXT_meshopt_compression` (using Meshopt `ATTRIBUTES`/`TRIANGLES`/`INDICES` filters).
  - Keep `gltf-validator` validation active on emitted JSON + binary buffers.
  - Extend `ModelDescriptor3D` (`packages/core/assets`) with `decodedBufferBytes` alongside compressed `bufferBytes` so `ModelBudget` reserves accurate transfer vs GPU memory budgets.
- In `packages/backends/render-pixi/src/three/modelLoader.ts`:
  - Relax `checkBindings` (`lines 69-71`) exclusively for `bufferViews[*].extensions.EXT_meshopt_compression` (validating required integer `buffer`, `byteOffset`, `byteLength`, `byteStride`, `count`, `mode`, optional `filter` and forbidding any URI fields); continue rejecting all unknown `textures`/`bufferViews` extensions.
  - Wire `MeshoptDecoder` (`three/addons/libs/meshopt_decoder.module.js`) via `loader.setMeshoptDecoder(MeshoptDecoder)` after `await MeshoptDecoder.ready` (awaited once inside the Effect asset loader, zero hot-path overhead). Keep decoder WASM/JS inline-compatible for mini-game subpackages (no dynamic `fetch` of external `.wasm` when bundled).

### 2. Offline MikkTSpace Tangent Generation

- Inside `compileModel`, scan every triangle primitive whose assigned material defines `normalTexture` (or `clearcoatNormalTexture`) and whose attributes include `POSITION`, `NORMAL`, and `TEXCOORD_0` but omit `TANGENT`.
- Run bundled `mikktspace.module.js` offline in deterministic vertex order, unwelding only vertices whose computed tangent handedness or basis differs beyond epsilon, then re-indexing before vertex-cache optimization and Meshopt compression.
- Record generated tangent byte growth in compilation diagnostics.

### 3. Expanded glTF PBR Extensions & `Surface3D` Maps

- Add to `profile.ts#extensions`:
  - `KHRMaterialsIOR`, `KHRMaterialsSpecular`, `KHRMaterialsSheen`, `KHRMaterialsIridescence`, `KHRMaterialsAnisotropy`, `KHRMaterialsTransmission`, `KHRMaterialsVolume`.
- Update `textures(material)` and `splitTextureRoles(json)` in `profile.ts` and `checkBindings(gltf)` in `modelLoader.ts` with exact sRGB vs linear-data role classification:
  - **sRGB color slots**: `baseColorTexture`, `emissiveTexture`, `specularColorTexture`, `sheenColorTexture`.
  - **Linear data slots**: `metallicRoughnessTexture`, `normalTexture`, `occlusionTexture`, `clearcoatTexture`, `clearcoatNormalTexture`, `clearcoatRoughnessTexture`, `specularTexture`, `sheenRoughnessTexture`, `iridescenceTexture`, `iridescenceThicknessTexture`, `anisotropyTexture`, `transmissionTexture`, `thicknessTexture`.
- Note on `KHR_materials_anisotropy`: glTF encodes tangent-space rotation vectors `(cos, sin, strength)` in RGB — always `"data"` role (never sRGB!) and requires valid `TANGENT` (which Step 2 guarantees offline).
- Extend `Surface3D` in `packages/features/graphics3d/src/components.ts` and `packages/backends/render-pixi/src/three/materials.ts`:
  - `roughnessMap: u32(0)`, `metalnessMap: u32(0)`, `aoMap: u32(0)`, `aoMapIntensity: f32(1)`, `lightMap: u32(0)`, `lightMapIntensity: f32(1)`.
  - Sample `roughnessMap`, `metalnessMap`, `aoMap` via `"data"` role; sample `lightMap` via `"color"` role (and set `channel = 1` when `uv1` exists, mirroring Three.js glTF convention).

### 4. Voxel PBR Swatches & Baked 8-Neighbor Corner AO

- Extend `packages/tools/voxel/src/schema.ts`:
  - Allow each entry in `palette` to remain either a `#rrggbb` hex string (backward-friendly shorthand for matte swatch) or a structured swatch object `{ color: hex, roughness?: number, metalness?: number, emissive?: hex, emissiveIntensity?: number }` validated by Effect Schema (`0..1` for roughness/metalness, `>= 0` for `emissiveIntensity`).
  - Add optional `ambientOcclusion?: { enabled: boolean, strength?: number }` on `voxelProfileSchema` (`delivery`).
- In `packages/tools/media/src/models/voxelGlb.ts`:
  - If all swatches have default PBR values (`roughness=1, metalness=0, emissive=#000000`), keep the single albedo PNG atlas unchanged.
  - When any swatch defines non-default `roughness` or `metalness`, pack a parallel `metallicRoughnessTexture` PNG (`R=255, G=round(roughness*255), B=round(metalness*255), A=255`) using the exact same `maxRectsPacker` UV layout (`NearestFilter`, `ClampToEdgeWrapping`).
  - When any swatch defines non-black `emissive`, pack a parallel `emissiveTexture` PNG and emit `KHR_materials_emissive_strength` if max `emissiveIntensity > 1`.
- In `packages/tools/voxel/src/mesh/surface.ts`:
  - When `ambientOcclusion.enabled` is true, compute 4-corner occlusion per exposed voxel face from its 3 coplanar-adjacent neighbors in the `layer + sign` plane:
    - `ao = (side1 && side2) ? 0 : 3 - (side1 + side2 + corner)` mapped monotonically via `1 - strength * (1 - ao / 3)`.
  - Encode the 4-corner AO signature (`ao0 | (ao1 << 2) | (ao2 << 4) | (ao3 << 6)`) into the greedy-merging key so greedy rectangles only merge faces with identical uniform corner AO (preventing stretched crevice shadows across large flat walls).
  - For any 4-vertex quad patch (`points.length === 4`) with varying corner AO, choose the triangulation diagonal in `ears()` that aligns with the brighter diagonal (`ao0 + ao2 > ao1 + ao3` vs `<=`) to eliminate classic voxel diagonal shading anisotropy.
  - Write normalized `COLOR_0` (`VEC4` unsigned byte normalized, RGB = AO factor, A = 255) into the GLB primitive; Three.js multiplies `vertexColors` with `baseColorTexture` automatically on both WebGL2 and WebGPU.

## Risks / Trade-offs

- **Mini-game Meshopt decoder compatibility**: Some mini-game environments restrict runtime `WebAssembly.compile` from arbitrary buffers. Bundle Three.js's pure-JS fallback (`meshopt_decoder.module.js` exposes both WASM and pure-JS paths) or allow per-target build config (`compression: "meshopt" | "quantize" | "none"`) with automatic target validation.
- **Voxel AO triangle growth**: Constraining greedy merging by 4-corner AO increases triangle counts near concave edges (typically 1.3x–2.2x) while leaving large flat exteriors merged. Making corner AO opt-in via `delivery.ambientOcclusion` ensures existing `maxTriangles` delivery budgets never fail unexpectedly.
