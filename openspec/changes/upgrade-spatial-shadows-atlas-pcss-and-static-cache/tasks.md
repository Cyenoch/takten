> `deliver-spatial-lighting` owns the stationary local shadow cache. Scope further work here to the atlas, directional cache, receiver bias and PCSS.

## 1. Single 2D Shadow Atlas & Deterministic Tile Allocator

- [ ] 1.1 Implement the quadtree 2D shadow atlas allocator (with guard bands, priority-ordered cascade/spot/point tile placement, and `PhysicalResourceLedger` accounting) in `packages/backends/render-pixi/src/three/` so all view shadows share one 2D depth atlas texture.
- [ ] 1.2 Update WebGL2 and WebGPU shadow shader injection to read `tkShadowTiles` metadata and clamp all shadow UVs inside each tile's `[uvMin, uvMax]` guard band; verify 4 cascades + 4 local spot lights stay within `MAX_TEXTURE_IMAGE_UNITS = 16`.

## 2. Static / Dynamic Shadow Tile Cache

- [ ] 2.1 Add optional static-caster classification (`shadowStatic` / chunk static parts), paired static cache depth atlas allocation, per-tile dirty hashing, and GPU depth-tile blit (`blitFramebuffer` on WebGL2 / `copyTextureToTexture` on WebGPU) followed by dynamic-only rasterization.
- [ ] 2.2 Add tests verifying stationary lights skip static caster draws on steady frames and invalidate only affected tiles when static geometry or lights move.

## 3. Receiver-Plane Depth Bias & Contact-Hardening PCSS

- [ ] 3.1 Extend `Light3D` in `packages/features/graphics3d/src/components.ts` with `shadowMode` (`"pcf" | "pcss"`) and `lightSize`; regenerate docs (`bun run docs`).
- [ ] 3.2 Implement `highp` receiver-plane depth bias (`dFdx`/`dFdy` with clamped Jacobian) and IGN-rotated Vogel-disk PCSS (8-tap blocker search + early-out + 16-tap variable-radius PCF) across WebGL2 (dual `WebGLSampler` over single depth storage) and WebGPU.
- [ ] 3.3 Add pixel and regression tests verifying contact-hardening penumbra scaling, grazing-slope acne suppression without Peter Panning, zero cross-tile atlas bleed, and `bun run check` + `bun run test` passing.
