> `deliver-spatial-lighting` owns the stationary local shadow cache. Scope further work here to the atlas, directional cache, receiver bias and PCSS.

## 1. Single 2D Shadow Atlas & Deterministic Tile Allocator

- [x] 1.1 Implement the quadtree 2D shadow atlas allocator (with guard bands, priority-ordered cascade/spot/point tile placement, and `PhysicalResourceLedger` accounting) in `packages/backends/render-pixi/src/three/` so all view shadows share one 2D depth atlas texture.
- [x] 1.2 Update WebGL2 and WebGPU shadow shader injection to read `tkShadowTiles` metadata and clamp all shadow UVs inside each tile's `[uvMin, uvMax]` guard band; verify 4 cascades + 4 local spot lights stay within `MAX_TEXTURE_IMAGE_UNITS = 16`.

## 2. Static / Dynamic Shadow Tile Cache

- [x] 2.1 Add optional static-caster classification (`shadowStatic` / chunk static parts), paired static cache depth atlas allocation, per-tile dirty hashing, and GPU depth-tile blit (`blitFramebuffer` on WebGL2 / `copyTextureToTexture` on WebGPU) followed by dynamic-only rasterization.
- [x] 2.2 Add tests verifying stationary lights skip static caster draws on steady frames and invalidate only affected tiles when static geometry or lights move.

## 3. Receiver-Plane Depth Bias & Contact-Hardening PCSS

- [x] 3.1 Extend `Light3D` in `packages/features/graphics3d/src/components.ts` with `shadowMode` (`"pcf" | "pcss"`) and `lightSize`; regenerate docs (`bun run docs`).
- [x] 3.2 Implement `highp` receiver-plane depth bias (`dFdx`/`dFdy` with clamped Jacobian) and IGN-rotated Vogel-disk PCSS (8-tap blocker search + early-out + 16-tap variable-radius PCF) across WebGL2 (dual `WebGLSampler` over single depth storage) and WebGPU.
- [x] 3.3 Add pixel and regression tests verifying contact-hardening penumbra scaling, grazing-slope acne suppression without Peter Panning, zero cross-tile atlas bleed, and `bun run check` + `bun run test` passing.

## Verification evidence

- A live shadow-only roof inside the baked directional transition leaked 109 red levels on WebGL2 while WebGPU returned zero. Preserving the atlas predicate and the live shadow factor brought the indoor checks to 29/29 on both WebKit backends.

- On an Apple M5 Pro with Bun 1.5.0 and Three r188, `spatial-shadows` passed 57 checks on WebKit WebGL2, 60 on WebKit WebGPU and 57 on Chrome WebGL2. WebKit reported 16 fragment texture units on WebGL2. Four cascades and four spots occupied 8,388,608 texels in one 4096² atlas. Linked WebGL programs used one comparison sampler and, for PCSS, a second raw sampler bound to the same texture. Each WebGPU receiver used one depth texture and one comparison sampler. A separate WebGPU device requested no optional features. Its reversed-depth PCSS test sampled a depth32float atlas and returned 0 in shadow and 236 in direct light.
- The pole's near, middle and far penumbrae measured 1.00, 4.40 and 7.76 pixels on WebGL2 and 1.00, 4.56 and 7.68 on WebGPU. Both filters kept an 80° receiver lit at zero authored bias with a maximum contact value of zero. The last two texels of adjacent projections stayed isolated under the widest PCSS kernel. Zero-radius spot and point sources matched PCF byte for byte.
- Rigid casters use `StaticTransform3D` or terrain membership. The cache compares exact coverage revisions and projection matrices per tile. Moving a wall, removing a batch member or moving one sun preserved the unrelated tile. Device replacement retired both atlas IDs and reproduced the first frame byte for byte. Preparing a model with a shadow pass allocated and released a 65,536-byte temporary atlas. Zero-intensity suns held no tiles.
- WebGL2 blits depth rectangles. WebGPU copies complete depth subresources and restores smaller rectangles with a scissored depth pass because depth copies must cover the full subresource. The device fixture exercised two 2048² mixed tiles under the 16 MiB mobile cache cap on both desktop backends. The overflow tile redrew on movement and acquired the returned slot. When the actor left, both previous positions cleared and the wall retained its shadow. Physical mobile hardware was untested. Chrome exposed no WebGPU adapter. [WebGPU texture copy validation](https://www.w3.org/TR/webgpu/#abstract-opdef-validating-gputexelcopytextureinfo)
- `spatial-perf-lighting --perf` passed 21 checks on WebGL2 and 23 on WebGPU at 1920 × 1080 on high quality. Across 100 samples per mode in ABBA order, full redraws took 18 caster draws and 9,648 triangles at the median. Stationary frames with caching issued zero shadow draws and zero copies. Moving frames took 5 draws, 180 triangles and 763,024 bytes of depth copies. The pre-atlas moving workload copied 808,392 bytes on WebGL2 and 8,388,608 bytes on WebGPU. All four cached outputs matched full redraws byte for byte with zero warm compiles.
- A high-quality desktop view used 64 MiB for active depth and 64 MiB for mixed static depth. With the integrated WebGPU renderer, median drained frame intervals on WebGL2 went from 2.56 to 1.98 ms stationary and 1.98 to 1.88 ms moving. WebGPU held at 2.88 ms stationary and went from 3.86 to 2.92 ms moving. Moving shadow GPU time fell from 0.676 to 0.167 ms, while stationary render pass time rose from 0.783 to 0.894 ms. An earlier paired run saw a higher stationary WebGPU interval (3.76 to 4.18 ms) and a higher moving WebGL2 CPU submission time (1.08 to 1.16 ms). WebGL2 GPU timers were unavailable.
- WebKit WebGL2 and WebGPU passed 397 and 399 lighting checks, 120 and 118 device checks, 21 and 23 contact checks, and 28 indoor, 17 terrain morph, 17 landscape and 2 scene shadow checks each. Targeted regressions passed 224 tests in nine files. The integration run owns the workspace-wide checks in task 3.3.
