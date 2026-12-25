# Design

## Context

See `proposal.md` for motivation. Current code observations:

- `packages/backends/render-pixi/src/three/device.ts:807-831` draws every opaque object twice whenever `capture === true`: first via `drawOpaque(renderer, scene, camera)` into `picture.opaque`, and again via full `renderer.render(scene, camera)` into `picture.linear`.
- `packages/backends/render-pixi/src/three/scene.ts:1549-1555, 1646` skips `Atmosphere` on WebGPU (`if (!gpu) this.atmosphereGL.bind(...)`) and assigns a plain `FogExp2`, losing height fog, start distance, horizon sky blending, additive attenuation and directional shadow distance fade.
- `packages/backends/render-pixi/src/three/viewMaterials.ts:138-146` rejects or strips `Decal3D.normalMap` whenever `gpu === true`, and lines `156-165` include `run.start` and `run.count` in the material variant cache key, forcing fresh clones and shader recompilations whenever decals move or expire.
- `packages/backends/render-pixi/src/three/deviceGPU.ts:419-460` (`installDecalsGPU`) only patches `material.colorNode`.
- `packages/backends/render-pixi/src/three/decals.ts:138` hardcodes `gl_FragCoord.z * 2.0 - 1.0`, assuming standard `[-1, 1]` GL NDC depth.
- Installed Three.js `0.188.0` supports `reversedDepthBuffer` on both `WebGPUBackend` and `WebGLRenderer` (using `EXT_clip_control` when available).

## Goals / Non-Goals

**Goals:**

- Cut opaque draw calls and PBR fragment work by 50% on views with scene-color/depth consumers via single-pass opaque rendering plus GPU copy/resolve.
- Achieve full pixel parity between WebGL2 and WebGPU for `Atmosphere` (height fog, horizon sky blend, shadow fade, additive fog) and `Decal3D` normal maps.
- Eliminate mid-gameplay decal material cloning and shader recompilation when dynamic decal index ranges shift.
- Enable capability-gated reversed-Z depth precision on WebGPU and `EXT_clip_control` + `DEPTH_COMPONENT32F` WebGL2 devices while unifying depth reconstruction across all spatial shaders.

**Non-Goals:**

- Full deferred G-buffer pipeline or screen-space reflections.
- Enabling reversed-Z on WebGL2 devices lacking `EXT_clip_control` or 32-bit float depth (e.g., `D24S8` fixed-point depth where reversed-Z provides no exponent benefit).

## Decisions

### Single-pass opaque render with GPU copy/resolve

- In `packages/backends/render-pixi/src/three/device.ts`:
  1. Ensure `picture.linear` carries a readable `DepthTexture` whenever `depth` consumers exist (on MSAA targets, resolve color and blit depth into `picture.opaque` via WebGL2 `blitFramebuffer(COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT)` or WebGPU copy/resolve pass).
  2. Partition `scene` visibility once per draw into `opaque` (opaque, masked, hashed) and `translucent` (transparent surfaces, refraction/depthGap programs, volumes).
  3. **Pass 1 (Opaque)**: Bind `picture.linear`, clear color+depth, render **only opaque** objects once.
  4. **Snapshot (only when `capture === true`)**: Resolve/copy `picture.linear` color (and depth if `depth === true`) into `picture.opaque` on the GPU (zero extra geometry submission or PBR shading).
  5. **Pass 2 (Translucent)**: Keep `picture.linear` bound with `autoClear = false` (preserving opaque color + depth), bind `picture.opaque` to transparent programs/volumes, and render **only translucent** objects on top.
- Subtract `drawOpaque()`'s duplicate full-scene shading pass completely; `viewCosts().opaqueCopies` reports the GPU copy accurately while opaque draw counts match an effect-free frame.

### Full WebGPU Atmosphere parity

- Replace the `FogExp2` WebGPU fallback in `scene.ts:1551` with a shared `AtmosphereGPU` TSL/WGSL node hook installed inside `deviceGPU.ts#viewMaterial` (or per-material output hook on lit and unlit WebGPU materials):
  - Evaluates the exact same log-space analytical integral `tkTransmission(distanceAlongRay, endHeight, rise)` as `packages/backends/render-pixi/src/three/atmosphere.ts:32-42` using `positionView`, `cameraPosition`, `tkFog` (`density, start, baseY, falloff`), `tkRange` (`horizonStart, horizonEnd, shadowFadeStart, shadowDistance`), `tkFogColor`, `tkClearColor` and `tkSky` cube texture.
  - Handles additive blending (`outgoingLight *= tkFogTrans * tkHorizon`) identically to WebGL2 `TK_ADDITIVE`.
  - Multiplies directional shadow intensity by `tkShadowWeight()` (`1.0 - smoothstep(shadowFadeStart, shadowDistance, -positionView.z)`).

### WebGPU Decal normal maps and zero-churn decal variants

- In `deviceGPU.ts#installDecalsGPU`:
  - Extend `projectPaint` (or pair `projectPaint` + `projectNormal`) to bind `run.normal` when present, sample `textureSampleGrad(paintNormal, paintNormalSampler, uv, dx, dy)` in the same loop, construct the projector TBN basis from row 7 tangent + row 4 projection axis, transform to view space, and blend `material.normalNode` weighted by `paint.a` (matching `decals.ts:168-170` exactly).
  - Update `viewMaterials.ts:138` to allow `run.normal` on lit WebGPU materials (`if (!run.normal || lit) return run;`).
- **Eliminate variant key churn**:
  - Remove `run.start` and `run.count` from the `ViewMaterials` cache key (`viewMaterials.ts:156-165`), keeping only `(source.id, source.version, instances, cutSignature, projected && table?.id, selected.length, normalMaskBits)`.
  - Update `tkDecal<n>`, `tkDecal<n>Normal`, and `tkDecal<n>Range` uniform values **in place** per frame on the cached `Variant`, so spawning/moving/expiring decals with the same slot signature triggers **zero** material clones and **zero** shader recompiles.

### Capability-gated reversed-Z depth

- Probe `reversedDepth` in `packages/backends/render-pixi/src/gpuCaps.ts`:
  - WebGPU: `true` (native `[0, 1]` NDC and `depth32float` support).
  - WebGL2: `true` only when `gl.getExtension("EXT_clip_control") != null` AND 32-bit float depth renderbuffer/texture support is verified; otherwise `false`.
- Enable Three.js `0.188.0`'s `reversedDepthBuffer` on `WebGLRenderer` / `WebGPURenderer` when `caps.reversedDepth === true` (and propagate to `camera.reversedDepth` for `Frustum` and `pick.ts:153`).
- Introduce a single uniform/constant pair `tkDepthRange` (`vec2(zScale, zBias)` or backend define) so all depth-reconstructing shaders (`decals.ts`, `cutaway.ts`, `deviceGL.ts` `depthGap`, `deviceGPU.ts` `getViewPosition`, `fields/volume.ts`) map `gl_FragCoord.z` and sampled depth cleanly under both `[-1, 1]` standard depth and `[0, 1]` reversed-Z (`near -> 1`, `far -> 0`, depth compare `<` vs `>` in `cutaway.ts`!).

## Risks / Trade-offs

- **MSAA depth blit support on WebGL2** → WebGL2 `blitFramebuffer` requires matching depth format between source MSAA renderbuffer and destination depth texture (`DEPTH_COMPONENT32F` or `DEPTH_COMPONENT24`); verify format parity in `deviceGL.ts` and fall back cleanly to single-sample depth copy if a host forbids MSAA depth blit.
- **Cutaway depth test sign flip under reversed-Z** → `cutaway.ts:212` (`ndc.z < tkCircle.z`) and `deviceGPU.ts:175` (`ndc.z.greaterThanEqual(circle.z)`) must flip inequality direction when `reversedDepth` is active; guard with explicit unit and pixel tests covering both conventions.
- **Uniform-only decal texture swaps across multiple receivers sharing a variant** → Keep `selected.map(r => r.color.id, r.normal?.id)` out of the GLSL/WGSL program cache key (already true) while ensuring per-receiver uniform updates happen cleanly before draw or keying lightweight `Variant` instances by texture IDs (never by `(start, count)` range integers!), avoiding shader recompilation completely while keeping per-receiver texture bindings race-free.

## Migration Plan

1. Refactor `device.ts` to single-pass opaque rendering + GPU copy/resolve for `picture.opaque`, verifying draw-count drop in `spatial-lenses` and `spatial-perf-encounter`.
2. Remove `(start, count)` from `ViewMaterials` cache keys and implement `installDecalsGPU` normal perturbation on WebGPU, enabling WebGL2-vs-WebGPU decal normal pixel comparisons.
3. Implement `AtmosphereGPU` TSL/WGSL node parity and remove the `FogExp2` shortcut from `scene.ts`.
4. Add `caps.reversedDepth` (`EXT_clip_control` + float depth on WebGL2; native on WebGPU), unify depth reconstruction across decals, cutaways, soft particles and volumetrics, and run full WebGL2-vs-WebGPU comparison suites.
