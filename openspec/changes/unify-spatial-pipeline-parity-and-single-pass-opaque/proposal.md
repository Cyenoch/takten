# Proposal

## Why

Several high-impact shortcuts currently split WebGL2 and WebGPU 3D behavior and double opaque rendering cost:

1. Whenever any translucent distortion shader, soft particle or volumetric field requests scene color or depth, `spatialDevice.draw()` renders every opaque mesh in the scene twice with full PBR shading (`drawOpaque` into `picture.opaque`, followed by a second full scene render into `picture.linear`).
2. `SpatialScene.prepareView` bypasses `Atmosphere` completely on WebGPU and falls back to `FogExp2`, silently dropping exponential height fog, distance start, horizon sky-cubemap blending, additive fog attenuation and directional shadow distance fade.
3. Projected `Decal3D` normal maps are unsupported on WebGPU (`installDecalsGPU` only modifies `colorNode`), and `ViewMaterials` keys cloned receiver materials by exact `(start, count)` decal index ranges, triggering mid-frame material cloning and shader recompilation whenever dynamic decals spawn or expire.
4. Open 3D vistas use standard depth buffers even on WebGPU and `EXT_clip_control`-capable WebGL2 devices where reversed-Z depth eliminates distant z-fighting.

## What Changes

- Replace the double opaque draw in `spatialDevice.draw()` with a single opaque/masked/hashed pass into the main linear target followed by a GPU copy/resolve of opaque color and depth into the snapshot texture only when consumers request it, then render transparent and volumetric passes once on top.
- Implement full WebGPU `Atmosphere` parity (analytical exponential height fog, distance start, additive attenuation, horizon sky-cubemap blending and directional shadow distance fade) matching WebGL2.
- Implement WebGPU `Decal3D` normal perturbation (`normalNode`) matching WebGL2 tangent-frame blending, and decouple per-frame decal range indices `(start, count)` from `ViewMaterials` variant cache keys so dynamic decals update uniforms without cloning materials or recompiling shaders.
- Enable capability-gated reversed-Z depth (`near -> 1`, `far -> 0`, `GreaterEqualDepth`) on WebGPU and WebGL2 hosts supporting `EXT_clip_control` plus 32-bit float depth, keeping standard depth cleanly on unextended mobile WebGL2 while unifying NDC depth reconstruction across decals, cutaways, `depthGap` and volumetrics.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Specify single-pass opaque capture with GPU copy/resolve, WebGL2/WebGPU parity for height fog, horizon blending and decal normal maps, zero-recompile dynamic decal range updates, and capability-gated reversed-Z depth precision.
- `system-rendering-shaders` — Specify clip-space depth-convention-agnostic reconstruction across decals, cutaways, soft intersections and volumetrics, plus uniform-driven decal range updates without per-range shader variants.

## Impact

Updates `@takten/render` (`GpuCaps` clip-control/float-depth probe) and `@takten/render-pixi` (`three/device.ts`, `three/deviceGL.ts`, `three/deviceGPU.ts`, `three/atmosphere.ts`, `three/decals.ts`, `three/viewMaterials.ts`, `three/cutaway.ts`, `three/scene.ts`, `fields/volume.ts` and `pixels/` WebGL2-vs-WebGPU comparison suites). No public ECS schema break and zero impact on 2D builds or simulation determinism.

## Non-Goals

Deferred G-buffer rendering, screen-space reflections (SSR) or forcing reversed-Z on unextended `D24S8` WebGL2 devices without `EXT_clip_control`.
