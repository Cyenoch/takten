# Why

Takten's 3D asset compilation, glTF material profile, `Surface3D` maps, and voxel export pipeline leave major runtime size, shading fidelity, and authoring capabilities unused despite native support in the installed Three.js `0.188.0` and `@gltf-transform` `4.5.1` toolchain:

1. **Uncompressed Float32 GLB buffers (`packages/tools/media/src/models/compile.ts`)**: Compiled models ship raw uncompressed float32 vertex buffers with no quantization, vertex-cache optimization, or Meshopt compression, inflating download sizes 3x–5x against strict Web and WeChat/Douyin Mini Game package limits (4 MB / 20 MB).
2. **Missing offline MikkTSpace tangents**: Normal-mapped glTF meshes without authored `TANGENT` attributes fall back at runtime to screen-space `dFdx/dFdy` cotangent frames (`deviceGL.ts`), which diverge from MikkTSpace normal-map bakes and add per-fragment ALU cost.
3. **Restricted glTF PBR extension whitelist & missing `Surface3D` maps (`profile.ts`, `components.ts`)**: `packages/tools/media/src/models/profile.ts` rejects standard glTF 2.0 PBR extensions (`KHR_materials_ior`, `KHR_materials_specular`, `KHR_materials_sheen`, `KHR_materials_iridescence`, `KHR_materials_anisotropy`, `KHR_materials_transmission`, `KHR_materials_volume`) even though Three.js `0.188.0` `MeshPhysicalMaterial` natively renders every one across WebGL2 and WebGPU. Meanwhile, `Surface3D` lacks `roughnessMap`, `metalnessMap`, `aoMap`, and `lightMap` slots.
4. **Flat matte-only voxel palettes without baked crevice AO (`packages/tools/voxel/src/schema.ts`, `voxelGlb.ts`)**: Voxel palettes only encode `#rrggbb` albedo strings (`roughness = 1`, `metalness = 0` hardcoded) and emit zero baked corner ambient occlusion, leaving metallic/emissive voxel parts and concave corners visually flat.

# What Changes

- **Offline Meshopt compression, quantization & vertex-cache reordering**: Extend `@takten/media/models` to apply deterministic `KHR_mesh_quantization`, `EXT_meshopt_compression`, and vertex-cache/overdraw optimization during model compilation, and wire Three.js `0.188.0`'s bundled `meshopt_decoder.module.js` into `modelLoader.ts` with validated `EXT_meshopt_compression` `bufferViews` handling and compressed/uncompressed byte-budget reporting.
- **Offline MikkTSpace tangent generation**: Generate deterministic MikkTSpace `TANGENT` vertex attributes offline during model compilation (via bundled `mikktspace.module.js`) whenever a normal-mapped primitive provides `POSITION`, `NORMAL`, and `TEXCOORD_0` without existing tangents.
- **Full glTF 2.0 PBR extension profile & `Surface3D` PBR texture slots**: Enable `KHR_materials_ior`, `KHR_materials_specular`, `KHR_materials_sheen`, `KHR_materials_iridescence`, `KHR_materials_anisotropy`, `KHR_materials_transmission`, and `KHR_materials_volume` in `profile.ts`, `splitTextureRoles`, and `modelLoader.ts#checkBindings` (preserving strict sRGB color vs linear data texture separation). Add `roughnessMap`, `metalnessMap`, `aoMap`, `aoMapIntensity`, `lightMap`, and `lightMapIntensity` to `Surface3D`.
- **Voxel PBR swatch properties & offline baked corner AO**: Extend `.voxel` palettes with optional per-swatch `roughness`, `metalness`, `emissive`, and `emissiveIntensity` encoded into compact atlas maps when non-default, plus opt-in deterministic 8-neighbor voxel corner ambient occlusion baked into `COLOR_0` (with AO-compatible greedy rect merging and anisotropy-preventing quad diagonal flip).

# Capabilities

### Modified Capabilities

- `module-content-assets` — Support Meshopt-compressed/quantized glTF models, offline MikkTSpace tangents, expanded glTF 2.0 PBR extensions, and `.voxel` PBR swatch schemas with baked corner AO.
- `module-build-packaging` — Compile and validate quantized/Meshopt models and report both compressed delivery bytes and unpacked GPU buffer budgets per target.
- `system-3d-rendering` — Decode Meshopt models via bundled decoder, preserve strict color/data texture roles across all glTF PBR extensions, and bind `Surface3D` roughness, metalness, AO, and lightmap textures.

# Impact

- **Affected packages**: `packages/tools/media`, `packages/tools/voxel`, `packages/tools/build`, `packages/features/graphics3d`, `packages/core/assets`, `packages/backends/render-pixi`.
- **Dependencies**: Reuses bundled `meshopt_decoder.module.js` and `mikktspace.module.js` from `three@0.188.0`, and `@gltf-transform/extensions@4.5.1` (`KHRMeshQuantization`, `EXTMeshoptCompression`, `KHRMaterialsIOR`, `KHRMaterialsSpecular`, `KHRMaterialsSheen`, `KHRMaterialsIridescence`, `KHRMaterialsAnisotropy`, `KHRMaterialsTransmission`, `KHRMaterialsVolume`). If an offline Meshopt encoder package is required at build time, pin its exact version in `@takten/media` only (never in runtime game packages).
- **Determinism**: Strictly offline asset compilation and presentation rendering; zero impact on simulation logic.

# Non-Goals

- Draco geometry decompression (Meshopt delivers faster decode, smaller decoder footprint, and native vertex quantization/animation support).
- Runtime procedural tangent recomputation for skinned morphs beyond existing vertex shaders.
- Transmissive refraction mip-pyramid rendering (handled by `add-transmission-pyramid-wboit-and-msaa-blend-preservation`).
