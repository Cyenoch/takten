# Tasks

## 1. Hashed alpha testing across spatial passes

- [x] 1.1 Extend `Surface3D.alphaMode` in `@takten/graphics3d` with `"hash"`, increment schema version with migration preserving existing `"opaque" | "mask" | "blend"` values, update authoring hints and regenerate docs via `bun run docs`. Verify with authoring, scene migration and command preset tests.
- [x] 1.2 Wire `alphaMode: "hash"` to Three.js `material.alphaHash = true` (`transparent = false`, `depthWrite = true`) in `three/materials.ts`, `three/viewMaterials.ts` and `three/pick.ts` (including shadow depth materials and opaque instancing buckets). Verify intersecting hashed cutout cards across opposing views, distance mip levels, shadows and displayed-frame picking on WebGL2 and WebGPU (“Intersecting foliage cards across distance and displayed picking”).

## 2. Shading-normal specular anti-aliasing and horizon occlusion

- [x] 2.1 Add `specularAaVariance` and `specularAaThreshold` policy fields to `@takten/render` `quality.ts` and inject `highp` rotation-invariant shading-normal derivative variance filtering (`alpha^2` expansion over perturbed shading normals, neutralizing duplicate axis-aligned geometric roughness addition) into built-in lit materials and `@spatial pbr` programs across `three/deviceGL.ts` and `three/deviceGPU.ts`. Verify with unit tests and normal-mapped metallic orbit/45-degree roll pixel checks (“Normal-mapped metallic surface under camera orbit and roll”, “Managed PBR surface with procedural normal detail”).
- [x] 2.2 Add geometric horizon specular occlusion (`clamp(1.0 + 1.3 * dot(R, geometryNormal), 0.0, 1.0)^2`) to normal-mapped IBL indirect specular evaluation on WebGL2 and WebGPU for built-in lit and `@spatial pbr` materials. Verify grazing normal-mapped cylinder pixel checks confirm sub-horizon attenuation while flat unperturbed surfaces stay identical (“Grazing normal-mapped silhouette under bright environment”).

## 3. Premultiplied-safe spatial display-transfer debanding

- [x] 3.1 Add deterministic screen-space triangular-PDF debanding dither (strictly clamped to `0 <= rgb <= alpha`) on 8-bit `UnsignedByteType` display-transfer encode passes in `three/deviceGL.ts` and `three/deviceGPU.ts`, leaving `HalfFloatType` linear targets un-dithered and exposing an explicit `deband` disable control for exact-bit captures. Verify smooth fog/sky gradient captures, premultiplied alpha invariant checks and disabled exact-reference parity on WebGL2 and WebGPU (“Smooth fog and sky gradient on 8-bit output”).

## 4. Offline normal-variance roughness mipmap prefiltering

- [x] 4.1 Implement deterministic offline normal-map variance prefiltering and linear-space color mipmap downsampling in `@takten/media` for paired `(normalMap, metallicRoughnessMap)` 3D assets, splitting shared roughness images cleanly when paired with distinct normal maps and documenting the option in `packages/tools/media/README.md`. Verify repeated-build determinism, untouched level 0 roughness, monotonic roughness growth on checkerboard-bump mips and unchanged flat regions (“Paired high-frequency normal and smooth roughness maps across mip levels”).

## 5. End-to-end qualification

- [x] 5.1 Run `bun run check`, `bun run test`, WebGL2 and WebGPU visual comparison suites (`bun packages/backends/render-pixi/pixels/run.ts`), and `openspec validate --all --strict --no-interactive`, confirming finite output under mobile half-precision stress coordinates and zero simulation hash or 2D-bundle regressions.

## Verification

- WebKit passed all 11 shading checks per backend. The optics fixture toggled debanding across low, medium and high tiers, with and without a display program, and with AA off, FXAA or SMAA. It compared exact disabled bytes, repeatability, quantization error, transparent black, half coverage and independent named and screen views. A pending shader left the encoded camera image byte-identical.
- The AA suite passed 32 checks on WebGL2 and 33 on WebGPU. The planar post suite passed six checks per backend. Triangular noise is applied at the first 8-bit display write. When a display program feeds a half-float AA input, the AA resolve owns that write.

## Workflow follow-up

- Archive the change with `openspec archive improve-spatial-shading-antialiasing-and-fidelity` after implementation and review pass all gates.
