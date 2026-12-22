# Proposal

## Why

A game should be able to light and animate a model, select a moving part and display a second camera in an existing 2D scene. Three.js provides the model, animation and rendering features. Takten can make them available through the same asset, scene, input and replay workflow as sprites.

## What Changes

- Add opt-in ECS data for spatial transforms, perspective and orthographic cameras, primitives, GLB models, billboards, surfaces, lights, environments and absolute clip playback with blending.
- Use Three.js for 3D and PixiJS for 2D, composition and the HUD. One Render provider owns frame order, device lifetime, named texture targets, post effects and capture. A game uses ordinary components and asset handles.
- **BREAKING** Extend the public `View` union with `View3D`. Callers of affine helpers must narrow to `View2D`. Direct implementations of `RenderApi` declare their spatial capability. Add projection, bounded screen rays and selection of visible surfaces.
- Carry the same model revision through import, live replacement, editing, prefabs, timelines, headless inspection and packaged games. Exclude spatial code and work from 2D-only builds.
- Exercise the full path in a playable 3D example in `examples/spatial`, including a transparent 3D camera target composited into its HUD.

## Capabilities

### New Capabilities

- `system-3d-rendering` covers drawables, surface and lighting controls, independent animation, instancing and selection.

### Modified Capabilities

- `system-ecs-determinism` adds spatial hierarchy, interpolation and restore rules.
- `system-camera-viewport` adds mixed view selection, projection and rays.
- `system-rendering-shaders` covers shared device state, depth, color, targets, effects and recovery.
- `module-content-assets` defines model validation, publication and resource lifetimes.
- `module-build-packaging` governs opt-in bundles, target capabilities and offline delivery.
- `module-scene-prefabs` covers spatial documents, overrides, spawning, reparenting and timelines.
- `module-editor-launcher` adds navigation, inspection, selection and undoable editing.
- `module-playtest-replay` adds pose reconstruction, recorded input and capture provenance.
- `module-cli-mcp` adds shared spatial queries, diagnostics and capture evidence.

## Impact

Add `@takten/graphics3d` for feature data and an optional Three.js implementation inside `@takten/render-pixi`. Extend the existing math, transform, camera, render, asset, scene and tools packages. Target `three@0.188.0`, matching declarations, the installed `pixi.js@8.23.0`, glTF Transform and the Khronos validator. The [design](design.md) records version checks, measured costs and release criteria.

Target WebGL2 on the web, editor and desktop webviews, WeChat and Douyin, plus explicitly selected browser WebGPU. Headless runs provide inspection and replay. Native game builds require a separate 2D configuration until a native backend provides spatial drawing. The first release covers visual 3D and spatial interaction. Physics and navigation are independent capabilities.
