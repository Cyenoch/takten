## 0. Managed material sampling

- [ ] 0.1 Support an explicit-gradient, linear material layer input in the spatial compiler and both renderer backends. Verify filtering, channel integrity, resource accounting and release with real pixels.
- [ ] 0.2 Use the managed layers in Suncrest terrain for authored surface normals, weathering and material transitions. Compare near, distant and oblique views on WebGL2 and WebGPU.
- [ ] 0.3 Preserve independent sRGB and alpha in spatial maps. Verify low and zero alpha, wrap and filter behaviour, shared mip storage, device recovery and release on both web backends.

## 1. Multi-Layer Terrain Splatting, Triplanar Cliffs & Contact Blending

- [ ] 1.1 Define `TerrainSurface3D` in `packages/features/graphics3d/src/components.ts` and implement 4–8 layer `DataArrayTexture` packing, height-map crevice blending, and sign-corrected Whiteout triplanar cliff projection across WebGL2 and WebGPU; regenerate docs (`bun run docs`).
- [ ] 1.2 Add opt-in terrain-to-prop contact blending (`terrainBlendRange`) for static rocks/props placed over `Terrain3D`.

## 2. Hex-Tiling Anti-Repetition, Micro-Detail Maps & POM

- [ ] 2.1 Add `hexTiling`, `detailMap`/`detailNormalMap`, and `heightMap`/`parallaxScale`/`parallaxSteps`/`parallaxSelfShadow` fields to `Surface3D` and implement `highp` integer-hashed 3-tap hex-tiling (with rotated `textureGrad` Jacobians and tangent normal recovery) plus binary-refined POM with self-shadowing across WebGL2 and WebGPU.
- [ ] 2.2 Add visual and numerical tests verifying zero hex-boundary mipmap seams at grazing angles, correct triplanar lighting on all 6 cardinal normals, and bounded grazing POM stability.

## 3. Deterministic Instanced Foliage, GPU Wind & Actor Bending

- [ ] 3.1 Define `Foliage3D`, `WindField3D`, and `FoliageBender3D` components in `packages/features/graphics3d/src/components.ts` and implement deterministic seeded terrain/surface scatter with chunked `InstancedMesh` distance fade.
- [ ] 3.2 Implement `WindField3D` vertex displacement and the camera-centered `256x256` rolling actor bend map (arc-length-preserving bend + smooth recovery) synchronized across color, shadow, and pick shaders on WebGL2 and WebGPU.
- [ ] 3.3 Add tests verifying identical scatter matrices for equal seeds, shadow-to-blade wind alignment, smooth bend/recovery under moving actors, and `bun run check` + `bun run test` passing.
