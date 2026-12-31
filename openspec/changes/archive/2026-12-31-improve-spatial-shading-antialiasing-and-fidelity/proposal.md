# Proposal

## Why

Lit 3D scenes on web and mobile WebGL2/WebGPU still exhibit four classic shading artifacts that hurt visual stability in motion:

1. Built-in geometric roughness clamping only differentiates the unperturbed geometric normal with an axis-aligned `max(abs(dFdx), abs(dFdy))` heuristic, leaving high-frequency normal maps and rotated silhouette edges prone to specular sparkling and camera-roll variance.
2. Standard mipmap downsampling of normal maps averages opposing vectors before renormalization, making bumpy surfaces appear unnaturally mirror-glossy at distance unless lost normal variance is folded into roughness mipmaps.
3. Normal maps that tilt the shading reflection vector below the geometric surface horizon leak spurious environment-map specular highlights along grazing silhouettes and crevices.
4. Cutout foliage, fences and fading props must choose between hard `mask` alpha (which pops or vanishes as mipmaps attenuate alpha) and sorted `blend` alpha (which fails on intersecting geometry), while 8-bit linear-to-sRGB display transfer lacks debanding dithering on smooth skies and atmospheric fog gradients.

## What Changes

- Add rotation-invariant shading-normal specular anti-aliasing (variance-space GGX roughness limiting computed from screen-space derivatives of the final shading normal in `highp`) across built-in and managed lit 3D surfaces on WebGL2 and WebGPU, with quality-tier controls.
- Add offline normal-map variance prefiltering into paired roughness mipmap chains during 3D model and texture media preparation, alongside linear-space color mipmap downsampling for color textures.
- Apply geometric horizon specular occlusion to normal-mapped image-based lighting (IBL) reflections to prevent sub-horizon reflection leaks at minimal fragment cost.
- Expose hashed alpha testing (`Surface3D.alphaMode: "hash"`) backed by order-independent spatial hash coverage with depth writes across main, shadow and displayed pick passes.
- Add deterministic screen-space debanding dither on 8-bit spatial display-transfer outputs (clamped to preserve premultiplied alpha `rgb <= a`), configurable per view and suppressible for exact-bit diagnostic captures.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Specify shading-normal specular anti-aliasing, horizon specular occlusion for normal-mapped IBL, hashed alpha testing (`alphaMode: "hash"`) with consistent depth/shadow/pick coverage, and 8-bit spatial display debanding.
- `system-rendering-shaders` — Specify `highp`-safe shading-normal derivative variance filtering and premultiplied-safe display-transfer dithering across WebGL2 and WebGPU, including explicit exact-reference controls for visual checks.
- `module-content-assets` — Specify deterministic offline normal-to-roughness variance mipmap prefiltering and linear-space color mipmap generation in the 3D media pipeline.

## Impact

Extends `@takten/graphics3d` (`Surface3D.alphaMode` enum migration and authoring hints), `@takten/render` (`QualityTier` shading-AA policy and display debanding configuration), `@takten/media` (offline normal-variance roughness mip baking and linear mipmap filtering) and `@takten/render-pixi` (`three/deviceGL.ts`, `three/deviceGPU.ts`, `three/materials.ts`, `three/pick.ts`, `three/viewMaterials.ts` and `pixels/` visual checks). Presentation-only; zero impact on ECS simulation storage, determinism or 2D-only build graphs.

## Non-Goals

Temporal anti-aliasing (TAA), motion-vector velocity buffers, cascaded shadow maps (CSM), baked lightmaps or changes to 2D rendering and simulation hashes.
