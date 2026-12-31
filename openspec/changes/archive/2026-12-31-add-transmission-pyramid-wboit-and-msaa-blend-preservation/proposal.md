# Why

Takten's 3D transparency and destination-blending path currently carries three visual and performance compromises:

1. **Global MSAA disable on `Multiply`/`Subtract` blends (`packages/backends/render-pixi/src/three/device.ts:751`)**: `const multisampling = readers.length ? 0 : samples` disables hardware MSAA for the entire 3D camera whenever even a single `Multiply` or `Subtract` decal, shadow blob, or effect is visible, causing sudden aliasing across every opaque edge in the viewport.
2. **No roughness-mipmapped opaque background pyramid (`device.ts:811-814`)**: `picture.opaque` disables mipmap generation, so physical refractive/transmissive materials (`KHR_materials_transmission` + `KHR_materials_volume` frosted glass, ice, murky water) and refracting `@spatial` shaders cannot sample roughness-blurred background radiance without aliasing or rendering a second full opaque pass.
3. **Centroid-sorted transparency popping (`packages/backends/render-pixi/src/three/instances.ts:237-259`)**: Overlapping translucent meshes, smoke shells, foliage cards, and intersecting VFX planes sort strictly by bounding-sphere centroid, producing sudden draw-order pops when the camera orbits and incorrect overlap on intersecting geometry.

# What Changes

- **Preserve MSAA with destination-reading blends**: Keep `picture.linear` multisampled when `Multiply`/`Subtract` readers are present, resolving the multisampled linear target into a single-sample destination readback texture (`blitFramebuffer` on WebGL2, single-sample resolve copy on WebGPU) only at destination-reader submission barriers.
- **Roughness-mipmapped opaque scene pyramid for transmission and volume absorption**: Generate a bounded, energy-conserving Gaussian/Kawase roughness mip pyramid from the single-pass opaque capture whenever visible transmissive materials (`KHR_materials_transmission`, `KHR_materials_volume`, `Surface3D` transmission) or refracting `@spatial` shaders request background sampling, reusing the single opaque capture instead of running an extra opaque pass.
- **Opt-in Weighted Blended Order-Independent Transparency (WBOIT)**: Add opt-in camera/material WBOIT using two MRT accumulation buffers (`RGBA16F` additive weighted color + `R8`/`R16F` multiplicative revealage cleared to `1.0`) with a `highp`-guarded depth-alpha weight function and full-screen resolve pass across WebGL2 (`drawBuffers` MRT) and WebGPU (`OITPassNode`-compatible MRT pass), while keeping transmissive and `Multiply`/`Subtract` materials cleanly routed on their ordered barrier paths.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Preserve MSAA across destination-reading blends, wire the roughness-mipmapped opaque pyramid for physical transmission/volume absorption, and support opt-in WBOIT for non-popping overlapping transparency.
- `system-rendering-shaders` — Specify `highp`-safe WBOIT accumulation/revealage blend equations, `fp16`-clamped depth-alpha weight bounds, roughness-pyramid downsample filters, and optional `sceneColorLod(uv, lod)` exposure for `@spatial` shaders.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/core/render`, `packages/tools/build`, `packages/backends/render-pixi`.
- **Dependencies**: Reuses native WebGL2 MRT (`WebGLRenderTarget({ count: 2 })` + `blitFramebuffer`) and Three.js `0.188.0` WebGPU MRT / `OITPassNode` primitives. Builds cleanly on `unify-spatial-pipeline-parity-and-single-pass-opaque` (single-pass opaque capture).
- **Determinism**: Strictly presentation-only; zero impact on simulation state.

# Non-Goals

- Per-pixel linked-list A-buffers or multi-pass depth peeling.
- Caustics photon mapping or screen-space reflection tracing (covered in `add-spatial-contact-shadows-hiz-ssr-smaa-and-camera-optics`).
