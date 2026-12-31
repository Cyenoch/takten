# Design: Single 2D Shadow Atlas, Static/Dynamic Caching, Receiver-Plane Bias, and PCSS

## Context

`add-cascaded-and-local-spatial-shadows` establishes 1–4 CSM splits and bounded local `SpotLight`/`PointLight` shadows. However, WebGL2 mobile GPUs frequently cap `MAX_TEXTURE_IMAGE_UNITS` at 16, static architecture re-renders into shadow maps every frame, and fixed-radius PCF + scalar bias trade acne against Peter Panning while losing physical contact hardening.

## Goals / Non-Goals

- **Goals**:
  - Consolidate all view shadow projections into a single 2D depth atlas (1 fragment texture unit).
  - Cache static casters per atlas tile with GPU depth blit + dynamic-only incremental rasterization.
  - Add Isidoro receiver-plane depth bias and Fernando/Jimenez IGN-rotated Vogel PCSS with strict atlas guard-band clamping.
- **Non-Goals**:
  - Hardware ray-traced shadows or sparse virtual shadow page streaming across multiple 16K atlases.

## Architecture & Decisions

### 1. Single 2D Shadow Atlas & Quadtree Tile Allocator

- Allocate one `DepthTexture` render target per active view (when shadows are enabled):
  - `low`: `1024 x 1024`, `medium`: `2048 x 2048`, `high`: `4096 x 4096` (clamped by `gpuCaps.maxTextureSize`).
  - Depth format: `DEPTH_COMPONENT32F` (or `DEPTH_COMPONENT24` fallback), `CompareFunc` hardware shadow comparison sampler + raw depth read for PCSS blocker search (on WebGPU, two sampler views of the same `GPUTexture`; on WebGL2, either raw depth fetch via `texelFetch`/linear depth compare or hardware `sampler2DShadow` for PCF + non-compare sampler object via `gl.bindSampler` for PCSS blocker search — zero extra texture copy!).
- **Deterministic Quadtree Allocator**:
  - Partition the atlas into power-of-two tiles (`1024`, `512`, `256`, `128`).
  - Priority order: directional CSM splits first (`0..splits-1`), followed by in-frustum shadow-casting `SpotLight`s and `PointLight` 6-face projections sorted by `(priority desc, screenCoverage desc, entityId asc)`.
  - Each tile reserves an inner **guard band** (`guardTexels = 4` on `medium`, `8` on `high` for PCSS) and publishes its clamped UV bounds `vec4(uvMinX, uvMinY, uvMaxX, uvMaxY)` plus light view-projection matrix into a compact shadow metadata uniform/storage table (`tkShadowTiles`).

### 2. Static / Dynamic Shadow Tile Cache

- Add an optional `shadowStatic: bool(false)` hint on drawables (or automatic static classification for terrain chunks and immobile `VisibilityRange3D` chunk parts).
- Maintain a paired **static cache depth atlas** (`picture.staticShadowAtlas`) lazily allocated only when at least one shadow tile contains static casters and has stable framing (stationary spot/point lights, or directional cascades snapped to coarse static world cells / when sun direction is static).
- Per tile per frame:
  - Track a deterministic tile revision hash `(lightMatrixHash, staticSetVersion)`.
  - If unchanged, **blit** the cached tile rectangle from `staticShadowAtlas` into `activeShadowAtlas` (`gl.blitFramebuffer(..., DEPTH_BUFFER_BIT, NEAREST)` on WebGL2; `copyTextureToTexture` on WebGPU), then rasterize **only dynamic casters** (`castShadow && !shadowStatic`) with `loadOp: "load"` / no depth clear!
  - If dirty (light moved, static caster added/moved/removed), clear the static tile, rasterize static casters into `staticShadowAtlas`, blit to `activeShadowAtlas`, and draw dynamic casters on top.

### 3. Receiver-Plane Depth Bias (Isidoro 2006)

- In `precision highp float;`, compute light-space derivatives across the 2x2 pixel quad:
  ```glsl
  vec3 dPosX = dFdx(shadowCoord);
  vec3 dPosY = dFdy(shadowCoord);
  float det = dPosX.x * dPosY.y - dPosX.y * dPosY.x;
  vec2 receiverBias = vec2(0.0);
  if (abs(det) > 1e-8) {
    float invDet = 1.0 / det;
    receiverBias.x = (dPosY.y * dPosX.z - dPosX.y * dPosY.z) * invDet;
    receiverBias.y = (dPosX.x * dPosY.z - dPosY.x * dPosX.z) * invDet;
    // Clamp slope bias to avoid spikes on silhouette edges / grazing grazing derivatives.
    receiverBias = clamp(receiverBias, vec2(-maxSlopeBias), vec2(maxSlopeBias));
  }
  ```
- For every tap offset `deltaUV` in blocker search or PCF, evaluate reference depth `refZ = shadowCoord.z + dot(deltaUV, receiverBias)`. This adapts depth bias per tap along the exact surface tangent plane.

### 4. Contact-Hardening PCSS Soft Shadows

- Enabled on `high` tier when `Light3D.shadowMode === "pcss"` (`"pcf" | "pcss"`, default `"pcf"`) with `Light3D.lightSize` (meters / angular radius for directional lights).
- **Step 1 — Blocker Search** (8 taps on IGN-rotated Vogel disk inside search radius `rSearch`, clamped to tile guard band):
  - Accumulate `blockerSum` and `blockerCount` for taps where `sampledDepth < refZ` (or `> refZ` under reversed-Z shadow projection).
  - Early-out: if `blockerCount == 0`, return `1.0` (fully lit, skip PCF!).
- **Step 2 — Penumbra Width**:
  - `avgBlocker = blockerSum / float(blockerCount);`
  - Directional (orthographic): `penumbra = lightSize * abs(shadowCoord.z - avgBlocker);`
  - Perspective (`SpotLight` / `PointLight`): `penumbra = lightSize * abs(zReceiver - avgBlocker) / max(avgBlocker, 1e-4);`
  - Clamp `filterRadius` to `[minTexelRadius, guardBandUvRadius]`.
- **Step 3 — Variable-Radius Vogel PCF** (16 taps rotated by `IGN(gl_FragCoord.xy) * 2*PI`), sampling hardware shadow comparison with receiver-plane depth bias and clamped tile UV bounds.

## Risks / Trade-offs

- **WebGL2 dual sampler binding on one depth texture**: Reading raw depth (blocker search) AND hardware PCF comparison (`sampler2DShadow`) from the same `WebGLTexture` requires binding two WebGLSampler objects to two texture units pointing at the SAME `WebGLTexture` storage (still only 2 units total vs 8–16!). Takten's `deviceGL.ts#installSamplers` ALREADY supports independent `WebGLSampler` objects sharing one storage `WebGLTexture`, making this clean and zero-copy.
- **Static cache VRAM cost**: Doubling a `4096^2` 32-bit depth atlas adds 64 MB VRAM. Gate the static cache atlas lazily (allocate only when static-cached lights exist, and cap static cache to `2048^2` on `medium` / `<= 16 MB` on mobile via `PhysicalResourceLedger`).
