# Spatial selection outlines

## Why

A selected object needs a readable exterior at different camera distances, even when it shares a draw with unrelated geometry. A separately authored shell loses part identity, diverges from the displayed pose and makes model replacement costly.

## What Changes

- Add `Outline3D` for an entity or its descendants, with a named part selector, display color, pixel width, visible and occluded opacity and overlap priority.
- Preserve named triangle ranges during model import and delivery so one material can draw several independently selectable parts together.
- Draw the exterior of the current selection in each eligible spatial view using the submitted pose, coverage and foreground depth. Account for the temporary GPU storage and release it when unused.
- Move selection outlines out of the pending stylized rendering proposal. Its thin exterior shadow, view-wide ink, stencil, toon and weather work retain their own scope.

## Capabilities

### Modified Capabilities

- `module-content-assets` preserves and validates named parts of delivered model primitives.
- `system-3d-rendering` selects live spatial entities, subtrees and named parts, including animated and batched draws.
- `system-rendering-shaders` defines per-view distance, depth, color and resource behavior on WebGL2, browser WebGPU and the native renderer.

## Impact

`@takten/assets` owns model part metadata. `@takten/graphics3d` owns the component, authoring and shared selection rules. The build and rendering packages carry the same part identities into each backend. Games replace auxiliary outline models, geometry extraction and duplicate animation controllers with selection on the displayed actors. The change uses the installed Three.js, glTF and GPU APIs.
