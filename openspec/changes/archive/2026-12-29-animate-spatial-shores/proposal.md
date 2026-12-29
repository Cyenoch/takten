# Proposal

## Why

A still water mesh cannot respond to wind or distinguish a falling drop from an impact. Rain, snow, surface color and the choice between a bridge and the water below it must reflect the same physical environment across views.

## What Changes

- Animate an authored water surface through one managed material. Use its depth relative to the opaque scene for shoals, deepening color and contact detail. Drive waves from the displayed wind, authored channel current and time. Let the opaque bed refract through shallow water and show broken reflections of visible objects in the same view.
- Accept bounded, world-anchored ripples from precipitation and interactions. Use the authored water level and extent for physical support, independently of motion in the shader.
- Apply the shared weather sample to opaque lit materials per camera, respecting actual shelter, slope, local depressions and porosity. Composite projected marks over that response.
- Exercise the runtime on existing river, stream, ford, pier and lake meshes. Replace the previous static water shading and independent weather height guesses.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` gains a shoreline material and a camera response to local weather across WebGL2, WebGPU and the native renderer.
- `system-rendering-shaders` gains signed opaque depth sampling and explicit tint composition for unlit spatial materials.

## Impact

`@takten/graphics3d` owns the water and weather presentation contracts. The build tools prepare the managed surface. Both rendering backends consume the same camera input. Games supply the water meshes, terrain, shelters and interaction records. The independent planar reflection, underwater optics and wave-equation proposal retains its wider scope.
