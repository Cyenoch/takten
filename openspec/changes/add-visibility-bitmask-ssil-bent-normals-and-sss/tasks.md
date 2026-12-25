## 1. Multi-Bounce GTAO & Bent Normals

- [ ] 1.1 Upgrade the GTAO pass in `packages/backends/render-pixi/src/three/` to compute and pack view-space Bent Normals alongside scalar AO, and apply Jimenez 2016 albedo multi-bounce recovery plus bent-normal diffuse/specular IBL cone occlusion across WebGL2 and WebGPU.
- [ ] 1.2 Add pixel tests verifying high-albedo corners recover multi-bounce luminance and occluded glossy overhangs eliminate sky specular leakage.

## 2. Visibility-Bitmask SSIL / SSGI

- [ ] 2.1 Implement half-res 32-bit visibility-bitmask SSIL (with WebGL2 SWAR `popcnt32`, WebGPU `countOneBits`, clamped `[0u, 31u]` sector masks, finite-thickness occluder handling, and mipmapped opaque color gathering) plus depth-normal cross-bilateral filtering.
- [ ] 2.2 Add tests verifying colored wall-to-floor indirect bounce light, thin-pillar background transmission, and zero edge light-leaking across depth discontinuities.

## 3. Thin-Surface Translucency & Separable Screen-Space SSS

- [ ] 3.1 Extend `Surface3D` in `packages/features/graphics3d/src/components.ts` with `subsurfaceMode` (`"none" | "thin" | "separable"`), `subsurfaceColor`, `subsurfaceRadius`, and `thicknessMap`; regenerate docs (`bun run docs`).
- [ ] 3.2 Implement inline `"thin"` dual-sided backlit transmission across all quality tiers and stencil-masked, specular-isolated 2-pass separable SSS on `high` tier (with depth-discontinuity rejection and graceful fallback to `"thin"` on `low`/`medium`).
- [ ] 3.3 Add cross-backend visual tests verifying backlit leaf transmission, soft skin terminator with crisp specular highlights, zero silhouette color bleed, and `bun run check` + `bun run test` passing.
