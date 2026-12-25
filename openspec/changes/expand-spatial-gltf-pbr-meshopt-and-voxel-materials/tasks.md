## 1. Meshopt Compression, Quantization & Offline MikkTSpace Tangents

- [ ] 1.1 Extend `ModelDescriptor3D` in `packages/core/assets` with decoded GPU buffer byte accounting and update `packages/tools/media/src/models/profile.ts` to register `KHRMeshQuantization` and `EXTMeshoptCompression`.
- [ ] 1.2 Add deterministic offline MikkTSpace tangent generation (via `mikktspace.module.js`), vertex-cache reordering, attribute quantization, and `EXT_meshopt_compression` to `packages/tools/media/src/models/compile.ts` with `gltf-validator` verification and target budget reporting in `packages/tools/build`.
- [ ] 1.3 Update `packages/backends/render-pixi/src/three/modelLoader.ts` to validate `bufferViews[*].extensions.EXT_meshopt_compression`, register Three.js `MeshoptDecoder`, and reserve accurate compressed vs GPU device bytes in `ModelBudget`; add round-trip decode & precision tests.

## 2. Expanded glTF 2.0 PBR Extensions & `Surface3D` Maps

- [ ] 2.1 Register `KHRMaterialsIOR`, `KHRMaterialsSpecular`, `KHRMaterialsSheen`, `KHRMaterialsIridescence`, `KHRMaterialsAnisotropy`, `KHRMaterialsTransmission`, and `KHRMaterialsVolume` in `packages/tools/media/src/models/profile.ts`, updating `textures()`, `splitTextureRoles()`, and `modelLoader.ts#checkBindings` for strict sRGB vs linear data separation.
- [ ] 2.2 Add `roughnessMap`, `metalnessMap`, `aoMap`, `aoMapIntensity`, `lightMap`, and `lightMapIntensity` to `Surface3D` in `packages/features/graphics3d/src/components.ts` and bind them in `packages/backends/render-pixi/src/three/materials.ts`; regenerate docs (`bun run docs`).
- [ ] 2.3 Add tests verifying every new glTF PBR extension compiles, validates, separates texture roles cleanly, and renders without color-space or missing-tangent errors on WebGL2 and WebGPU.

## 3. Voxel PBR Swatches & Baked 8-Neighbor Corner AO

- [ ] 3.1 Extend `packages/tools/voxel/src/schema.ts` and palette helpers to accept optional per-swatch `roughness`, `metalness`, `emissive`, and `emissiveIntensity`, plus `delivery.ambientOcclusion` configuration.
- [ ] 3.2 Implement deterministic 8-neighbor corner AO calculation, AO-compatible greedy rect merging, and anisotropy-preventing quad diagonal flip in `packages/tools/voxel/src/mesh/surface.ts`.
- [ ] 3.3 Update `packages/tools/media/src/models/voxelGlb.ts` and `voxelCost.ts` to emit packed `metallicRoughnessTexture`, `emissiveTexture`, `KHR_materials_emissive_strength`, and normalized `COLOR_0` vertex AO only when enabled/non-default; add tests verifying byte cost readback, matte backward behavior, PBR maps, and diagonal-flip symmetry, then run `bun run check` and `bun run test`.
