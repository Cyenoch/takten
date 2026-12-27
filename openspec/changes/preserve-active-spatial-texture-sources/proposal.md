# Proposal

## Why

In a steady Suncrest view, garbage collection can evict the sky and environment while the camera is still using them. Rebuilding the lighting stalls the next frame.

## What Changes

- Count spatial reads of cached images and atlas regions toward the source's last use.
- Let all views in a presentation or screenshot read their images before scheduled collection.
- Retain normal collection of idle images and invalidate derived textures on replacement, explicit unload and device recovery.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` — Count spatial use of a shared texture source across views.

## Impact

`@takten/render-pixi` owns the WebGL2 and WebGPU texture bridge and pixel checks. The change uses the existing asset lifetime and rendering APIs.
