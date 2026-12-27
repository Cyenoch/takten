# Design

## Context

See `proposal.md` for motivation. Current code observations:

- The previous `drawOpaque` path rendered a separate single-sample scene before the complete linear pass. A view with opaque inputs submitted opaque objects twice and refreshed WebGL2 shadows twice.
- `SpatialScene.prepareView` substitutes `FogExp2` for WebGPU atmospheric shading. Both WebGPU directional shadow paths already apply the camera fade in `cascadesGPU.ts`.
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

Use Three r188's material queues. Keep masked and hashed slots in the opaque queue and all eligible casters in shadow lists, including transparent slots in mixed meshes. Take the snapshot before the first transparent draw, even when ordinary glass precedes the first reader. Keep the original linear color and depth attachments for transparent depth tests and blending.

- WebGL2 uses the main camera's first transparent `Object3D.onBeforeRender` callback. Blit the requested attachments with `NEAREST` between equal-size framebuffers, restoring both bindings through Three's state cache. Match the snapshot to the source depth format, D24 for standard depth and D32F for reversed depth. A depth-only snapshot needs a minimal R8 attachment for r188's WebGL render target setup. Skip its color blit.
- WebGPU uses the same callback for single-sample inputs and multisampled color alone. `copyFramebufferToTexture` ends the active pass and resumes with load operations in the same encoder. Name the existing depth attachment with a `DepthTexture` to make it accessible.
- For WebGPU multisampled depth, render with `transparent = false`, then use one full-screen triangle to write sample zero to single-sample depth and, when needed, copy resolved linear color. Resume with `opaque = false` and `autoClear = false`. Both calls share the same camera and explicit `updateFrame`, so Three refreshes shadows once. Restore renderer state after each stage.
- Keep each snapshot with its view. Refresh it once per admitted display, replace an overlay snapshot on the first clean screenshot and reuse it on subsequent screenshots. Release attachments when demand, size, quality, view or device changes. Count one logical capture against the scene budget and report the actual resolves and attachment bytes.

### Full WebGPU Atmosphere parity

- Bind the same view inputs on both backends. Use Three r188's `scene.fogNode` for built-in and managed PBR shading after lighting and before output premultiplication. Managed unlit programs own their final color.
- Evaluate the log-space integral in `atmosphere.ts` along the perspective ray or parallel orthographic ray. Height fog integrates from the eye plane. Distance and combined fog integrate the interval beyond `start`.
- Use forward depth for horizon and shadow fade. Match the visible equirectangular panorama's rotation, intensity and mip, falling back to the view clear color. Keep prefiltered environment lighting independent.
- Attenuate additive emission by transmission and remaining horizon visibility. Apply coverage once to atmospheric light on associated surfaces. Distinguish custom additive and source-over programs in the node cache, including view clones.
- Reuse one fog node per scene across changing views, refresh replaced panorama bindings even for stationary meshes and release them on teardown. The existing single and cascaded filters in `cascadesGPU.ts` apply directional fade once.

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
- Let Three r188 own depth comparison and clear inversion through `reversedDepthBuffer`. Restore Three's reversed state after each shared WebGL reset and release it before Pixi resumes. Select the convention again on device replacement, independently of color quality and scene-input admission.
- Prepare the Three camera before culling and before sampling the displayed view. Propagate the same convention to each cascade and cloned selection camera. Keep engine-space positions, distances, simulation and public projection helpers in their original units.
- Use Three's `USE_REVERSED_DEPTH_BUFFER` define for GLSL and its TSL depth operations on WebGPU. Inverse projection consumes raw depth on both reversed paths and `2 * raw - 1` on standard WebGL. Reverse the strict foreground test in CPU bounds, fragment coverage, matching shadows and ID passes together. Keep opaque snapshots in device depth for soft intersections and bounded volume integration.

## Risks / Trade-offs

- **MSAA inputs** require matching depth formats for WebGL2 blits. WebGPU texture copies require matching sample counts, and a regular depth sampler cannot read a multisampled texture. Compare edge pixels against an independently rendered opaque reference at the same sample count. Sample zero preserves a real surface at depth discontinuities.
- **Destination blends** sample the current color after preceding transparent draws. Keep the existing single-sample view selection for these readers. Forcing a multisampled framebuffer through the existing WebGL2 destination copy loses blended color on both WebKit and Chromium.
- **Cutaway depth test sign flip under reversed-Z** → `cutaway.ts:212` (`ndc.z < tkCircle.z`) and `deviceGPU.ts:175` (`ndc.z.greaterThanEqual(circle.z)`) must flip inequality direction when `reversedDepth` is active; guard with explicit unit and pixel tests covering both conventions.
- **Uniform-only decal texture swaps across multiple receivers sharing a variant** → Keep `selected.map(r => r.color.id, r.normal?.id)` out of the GLSL/WGSL program cache key (already true) while ensuring per-receiver uniform updates happen cleanly before draw or keying lightweight `Variant` instances by texture IDs (never by `(start, count)` range integers!), avoiding shader recompilation completely while keeping per-receiver texture bindings race-free.

## Migration Plan

1. Refactor `device.ts` to single-pass opaque rendering + GPU copy/resolve for `picture.opaque`, verifying draw-count drop in `spatial-lenses` and `spatial-perf-encounter`.
2. Remove `(start, count)` from `ViewMaterials` cache keys and implement `installDecalsGPU` normal perturbation on WebGPU, enabling WebGL2-vs-WebGPU decal normal pixel comparisons.
3. Implement `AtmosphereGPU` TSL/WGSL node parity and remove the `FogExp2` shortcut from `scene.ts`.
4. Add `caps.reversedDepth` (`EXT_clip_control` + float depth on WebGL2; native on WebGPU), unify depth reconstruction across decals, cutaways, soft particles and volumetrics, and run full WebGL2-vs-WebGPU comparison suites.
