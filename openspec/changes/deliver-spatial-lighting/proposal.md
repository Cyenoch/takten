# Proposal

## Why

Scenes with many fixtures lose local lights when a camera reaches its limit. A moving character can stay dark beside a lamp or receive light through a closed wall, and authors cannot tell which choice a renderer made.

## What Changes

- Add clustered local lighting for orthographic and perspective views on WebGL2, WebGPU and the native renderer.
- Reuse stationary shadow work, keep animated occluders current and support explicit architectural occlusion for bounded local lights.
- Bake directional diffuse bounce into spatial probe volumes and reject samples across walls and floors.
- Show per-view lighting decisions, coverage, resource costs and cache behavior in the editor. Exercise the same paths through repeatable rendering checks.

## Capabilities

### New Capabilities

### Modified Capabilities

- `system-3d-rendering` covers clustered local lights, cached shadows, direct visibility and indirect irradiance.
- `system-rendering-shaders` covers device-specific light selection, sampling and resource lifetimes.
- `module-editor-launcher` covers per-view lighting inspection and reproducible comparisons.

## Impact

The graphics3d feature owns lighting data. Render owns view and diagnostic contracts. The Pixi and native backends own graphics resources and shading. Media and build tools prepare offline data. The editor and CLI consume the same observations. All changes affect presentation or authoring. Existing simulation inputs, scene identities and game rules retain their owners.
