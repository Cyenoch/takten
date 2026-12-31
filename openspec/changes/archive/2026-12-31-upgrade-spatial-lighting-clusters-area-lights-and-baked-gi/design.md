# Design

## Context

The December 25 draft predates `openspec/changes/archive/2026-12-29-deliver-spatial-lighting`. That delivery owns distributed local lights, visibility, probe loading and inspection on all three renderers. The requirements for frustum admission, local lights distributed across a view and spatially varying diffuse irradiance in `system-3d-rendering` and the cross-device lighting contract in `system-rendering-shaders` apply here.

## Rectangular emitter

`Light3D` version 5 appends `rectArea`. Existing lights preserve their kind, shadow mode and source radius. The two new dimensions default to one metre. Authoring validates the stored float32 values and direct ECS writes receive the same check at synchronization. Errors name the entity and the offending field. The local XY rectangle emits along local −Z. Its sampled up vector retains roll. Width and height set the physical size independently of transform scale. A collapsed up or emission axis excludes the panel with `invalid-direction` until a valid pose returns.

Project the two oriented half edges onto each frustum plane. This keeps a long panel that crosses a view edge even when its centre lies outside. Rank positive, layer-visible candidates by descending priority, then descending intensity times area divided by squared camera distance, then ascending world domain and entity ID. Admit zero on low, four on medium and eight on high. Report exclusions per view. Panels occupy neither the point and spot table nor a shadow tile. The native command stream encodes five kinds and has no LTC table bindings. Report a visible panel there as `unsupported` or, on low, `budget`. Its submission as a spot would illuminate the wrong surfaces.

Three.js 0.188.0 provides the rectangular light, GGX fit and cosine integral. On first use, `RectAreaLightUniformsLib.init()` calls `RectAreaLightTexturesLib.init()` and registers the four CPU descriptors. WebGPU supplies those descriptors to `RectAreaLightNode.setLTC`. Each rendering device uploads and tracks one pair of 64 × 64 RGBA textures, float32 when linearly filterable or half-float otherwise. Reserve two fragment texture slots and include the admitted count in the WebGL2 color program layout. Rebuild the device resources after loss.

WebGPU devices in one page can enable different optional features. In r188, `WGSLNodeBuilder.isAvailable` caches `float32Filterable` across renderers. Both `RectAreaLightNode.setupDirectRectArea` and `WGSLNodeBuilder.isUnfilterableFormat` consult that cache. Selecting textures in the light node alone can still leave the sampler on the wrong path. The spatial renderer uses Three's `Renderer` with Pixi's device, `StandardNodeLibrary` and the existing view lighting. Its `WebGPUBackend.createNodeBuilder` supplies a builder that queries the current renderer for this feature and delegates all other checks to Three.

At normal incidence Three r188 normalizes the zero projection of the view vector onto the tangent plane. This can black out a front-facing orthographic receiver. Keep the true view angle for the table lookup. For a vanishing projection, choose an orthogonal unit tangent for the integral. Apply this at the material's WebGL2 compile hook and the WebGPU lights node's rectangular-light entry point. Use the same rule for the clearcoat normal. The installed shader chunks, node classes and table data remain owned by Three.

## Local lights

`packages/render/src/lightClusters.ts` reuses a per-view array of unsigned masks. It projects conservative point and spot bounds onto 16 × 9 tiles and 24 positive-depth bands. Orthographic bands are linear and perspective bands logarithmic. Clamp both ends of each axis. Intersect the XY and depth words in the fragment shader before testing the actual range and cone. At 256 lights the masks occupy (144 + 24) × 8 × 4 = 5,376 bytes. Every admitted light can overlap a single region.

The original WebGPU `atomicAdd` list with a fixed per-cell cap could drop lights in a crowded region. Its WebGL2 counterpart used three extra textures. The delivered masks cover the full budget and share one CPU assignment across devices. WebGL2 uses two uniform blocks, WebGPU uses TSL uniform buffers and native wgpu uses storage. Each renderer applies the physical response once. The Three backends exclude separately mapped shadow casters from the masks. Native applies the matching shadow by light index.

`Environment3D.localLights` defaults to `auto` with 4, 8 and 16 local lights by tier. Both `clustered` and the `direct` reference admit 4, 64 and 256. The published compact capacity of 16 supersedes the draft's threshold of 8. A clustered view uses direct traversal up to that capacity or when masks would skip at most one eighth of light-cell pairs. Both paths preserve admission order and diagnostics.

## Baked diffuse lighting

`@takten/media/model-bake` produces deterministic TKPV data. The `@takten/graphics3d` loader owns validation, source names, replacement and invalidation. The original `packages/core/assets` handle and duplicated component dimensions would split ownership. The bake supplies the grid and local span, and `Transform3D` places the volume.

A version 6 sample has nine signed RGB coefficients and validity in seven RGBA rows, six 4 × 4 visibility faces and eight shared plane rows. A packed depth word contains four six-bit codes. Converting the entire page to the draft's RGBA16F would lose visibility bits. Both Three backends fetch RGBA32F texels and native reads float32 storage.

Reject invalid and geometrically occluded neighbours among the eight trilinear corners. Use the geometric normal to resolve contact near a separating surface. A fixed offset along the shading normal could cross a thin partition, especially with a normal map. Renormalize surviving weights, evaluate L2 in the volume frame and clamp the resulting irradiance to zero from below. A blocked or missing sample preserves the environment. A lightmapped receiver uses its baked surface term once.

## Verification

[Verification](verification.md) records boundary, load, recovery and pixel comparisons using independent engine fixtures. Device-specific results and the repository integration gates have separate evidence.
