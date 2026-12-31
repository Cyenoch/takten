## 0. Managed material sampling

- [x] 0.1 Support an explicit-gradient, linear material layer input in the spatial compiler and both renderer backends. Verify filtering, channel integrity, resource accounting and release with real pixels.
- [x] 0.2 Use the managed layers in a spatial terrain fixture for authored surface normals, weathering and material transitions. Compare near, distant and oblique views on WebGL2 and WebGPU.
- [x] 0.3 Preserve independent sRGB and alpha in spatial maps. Verify low and zero alpha, wrap and filter behaviour, shared mip storage, device recovery and release on both web backends.

## 1. Multi-Layer Terrain Splatting, Triplanar Cliffs & Contact Blending

- [x] 1.1 Define `TerrainSurface3D` in `packages/features/graphics3d/src/components.ts` and implement 4–8 layer `DataArrayTexture` packing, height-map crevice blending, and sign-corrected Whiteout triplanar cliff projection across WebGL2 and WebGPU; regenerate docs (`bun run docs`).
- [x] 1.2 Add opt-in terrain-to-prop contact blending (`terrainBlendRange`) for static rocks/props placed over `Terrain3D`.

## 2. Hex-Tiling Anti-Repetition, Micro-Detail Maps & POM

- [x] 2.1 Add `hexTiling`, `detailMap`/`detailNormalMap`, and `heightMap`/`parallaxScale`/`parallaxSteps`/`parallaxSelfShadow` fields to `Surface3D` and implement `highp` integer-hashed 3-tap hex-tiling (with rotated `textureGrad` Jacobians and tangent normal recovery) plus binary-refined POM with self-shadowing across WebGL2 and WebGPU.
- [x] 2.2 Add visual and numerical tests verifying zero hex-boundary mipmap seams at grazing angles, correct triplanar lighting on all 6 cardinal normals, and bounded grazing POM stability.

## 3. Deterministic Instanced Foliage, GPU Wind & Actor Bending

- [x] 3.1 Define presentation `Foliage3D` and `FoliageBender3D`, consume the shared weather `WindField3D`, and use deterministic terrain or surface scatter and distance fade on instanced models.
- [x] 3.2 Use the weather sample for vertex displacement. Roll the 256 × 256 actor field with the camera, preserve tip reach and recover with advancing time. Match color, shadow and pick coverage on WebGL2 and WebGPU.
- [x] 3.3 Add tests verifying identical scatter matrices for equal seeds, shadow-to-blade wind alignment, smooth bend/recovery under moving actors, and `bun run check` + `bun run test` passing.

## 4. Landscape integration

- [x] 4.1 Blend soil, gravel, grass and rock with height, inclination, paint and relief in a managed spatial material. Exercise stochastic layer gradients, normal recovery and the empty-mask case.
- [x] 4.2 Share the weather clock, anchored displacement, actor field and conservative bounds with native. Verify camera movement, pause, scene replacement and restoration.
- [x] 4.3 Cross-fade the existing exact and base handles per view, preserving the complete fallback, transparent surfaces, shadows, outline masks and displayed picks.
- [x] 4.4 Exercise actual outdoor models and detail scatter from the game entry. Compare close, overhead and grazing views, frame time, residency, overdraw and silhouette stability.

## Generated rigid model levels (LOD)

- [x] LOD.1 Import rigid GLB level recipes through the model build, retain exact inputs and validate generated scene, instance, part, color and mask fidelity at the published model boundary.
- [x] LOD.2 Certify both surface directions under transformed instances and revalidate captured source, target and recipe changes in development and packaged outputs. Exercise failed replacement and exact source reuse.
- [x] LOD.3 Measure repeated outdoor models from close, overhead, distant and grazing views. Compare geometry, alpha coverage, overdraw and memory with tighter cards and an octahedral atlas. Qualify transitions and costs on each rendering backend.

The project owner accepted the last verification item on the strength of the targeted runs in [verification.md](verification.md). Workspace-wide checks run separately on the integrated revision.
