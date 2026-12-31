# Design: Transmission Mip Pyramid, WBOIT, and MSAA Blend Preservation

## Context

A destination-reading blend depends on every earlier draw. A refracting material needs only the opaque background. Intersecting translucent shells need a result that varies continuously as the camera moves. Treating all three as ordinary sorted transparency forced a view-wide MSAA downgrade, duplicated opaque shading for glass and exposed centroid ordering seams.

## Decisions

### Destination barriers

The view selects a supported sample count from its AA policy and color and depth formats. A view with visible Multiply or Subtract readers retains one single-sample destination snapshot in the linear format. Each reader refreshes it immediately before its color draw so consecutive readers see the previous blend, including its coverage.

- WebGL2 blits the multisampled color into a depthless target and restores the read and draw bindings. Single-sample views use a framebuffer texture.
- WebGPU uses Three.js r188's framebuffer copy. The renderer ends the render pass, copies the resolved color in the same command encoder and resumes with the prior color and depth loaded.

The view releases the snapshot when the final reader leaves. Each MSAA barrier incurs one additional color resolve, regardless of how many readers share the allocation.

### Single opaque capture and filtered mip levels

A visible physical transmission material, a reachable `sceneColorLod(uv, lod)` call or screen-space indirect lighting requests filtered color. These consumers share level zero with ordinary scene-color readers and reflections. A reflection-only view can use hardware mip generation. Depth stays at full resolution. The scene-input budget applies once per view and an omitted consumer is named in `skippedSceneInputs`.

The filtered chain contains up to six reductions, bounded by the largest image dimension. Each step samples the previous level at four symmetric offsets of 0.75 texels in linear light. A per-channel limit on an isolated peak suppresses fireflies while preserving a constant HDR field. The reducer writes to one half-size scratch target with a shrinking viewport and copies the result into the next mip. Sampling and writing always use distinct attachments. Both shading languages clamp explicit LOD to the available range and honor the backend UV origin.

Physical `Surface3D` materials and imported glTF glass use a view-specific variant with Three's built-in transmission request disabled. The WebGL2 variant supplies the physical transmission fragment and WebGPU uses a physical material backdrop. Both retain diffuse and specular lighting, use the refracted exit point and per-instance world scale, select LOD from roughness and IOR, and apply Beer–Lambert absorption along the ray. Zero authored attenuation distance means infinite distance. The red transmission and green thickness channels use their respective texture transforms and UV sets. Transmittance also determines how much of an empty target's alpha survives. Model preparation warms the same variants and releases its temporary images.

### Weighted blended transparency

`Camera3D.transparency` defaults to `"sorted"`. A request for `"wboit"` requires a linear HDR view, half-float color targets and two independently blended color attachments. WebGL2 checks `OES_draw_buffers_indexed` and the draw-buffer limit. WebGPU checks the device attachment limit. Ineligible views use the sorted path and report `"wboit"` in `skippedSceneInputs`.

The weighted pass accepts normal-over materials and Takten's equivalent premultiplied blend. Particles admitted to this pass can share a run across sorted barriers. The resolve precedes the ordered pass, which handles `Surface3D.ordered`, scene-color readers, physical transmission, destination readers and other blend modes.

Both backends use the original opaque depth with depth writes disabled. WebGL2 uses the resolved depth attachment and indexed blend functions. WebGPU shares the multisampled depth and uses TSL MRT blend modes. Three.js r188's standalone `OITPassNode` filters by normal blending, while Takten also needs custom premultiplied materials and ordered barriers within its existing render target. The view owns both attachments and allocates them only for visible weighted draws.

- `RGBA16F` accumulation starts at zero and adds weighted premultiplied RGB and weighted alpha.
- `R8` revealage starts at one and multiplies by one minus the fragment alpha.
- For `z = min(abs(viewZ), 1000)`, the high-precision weight is `clamp(10 * alpha / (1e-5 + (z / 5)^2 + (z / 200)^6), 0.01, 3000)`. Explicit products avoid high powers of unbounded depth. An HDR peak bound caps each contribution and a common factor of 1/128 gives the half-float sums headroom for more than 2,000 full-weight layers.
- The resolve divides accumulated RGB by `max(accum.a, 1e-7)` and composites the result with coverage `1 - revealage` using premultiplied over. Zero coverage preserves the opaque pixel.

## Resource ownership and trade-offs

The frame report separates `wboit`, `destination`, `opaque` and `pyramid` bytes per view. The pyramid includes its scratch image, which also contributes to the transient breakdown. The linear target owns shared depth. The resource ledger retires view allocations on disable, resize or device loss. Timed frames distinguish opaque, weighted and ordered stages when timestamps are available.

Weighted blending approximates interpenetration. Applications can request exact sorted composition on particular surfaces. Revealage has eight-bit precision and very deep stacks of translucent geometry can saturate. Destination readers retain the bandwidth cost of a full-resolution snapshot per barrier. The mip filter bounds both scratch memory and reduction passes at the cost of a maximum blur radius.
