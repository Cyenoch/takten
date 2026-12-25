# Design: Transmission Mip Pyramid, WBOIT, and MSAA Blend Preservation

## Context

Three bottlenecks in `packages/backends/render-pixi/src/three/` degrade transparency quality and hardware MSAA:

1. `device.ts:751` sets `multisampling = readers.length ? 0 : samples` because `copyFramebufferToTexture` in WebGL2 cannot copy directly from a multisampled renderbuffer without a resolve step.
2. `device.ts:811-814` allocates `picture.opaque` without mipmaps (`generateMipmaps: false`), preventing roughness-dependent blur for `KHR_materials_transmission` + `KHR_materials_volume` and frosted refraction shaders.
3. `instances.ts:237-259` relies solely on bounding-sphere centroid sorting for transparent draws, which fails on concave, nested, or intersecting transparent meshes.

## Goals / Non-Goals

- **Goals**:
  - Eliminate the global MSAA disable penalty caused by `Multiply`/`Subtract` blends.
  - Reuse the single-pass opaque capture (from `unify-spatial-pipeline-parity-and-single-pass-opaque`) to build a compact roughness-mipmapped pyramid on demand.
  - Provide opt-in McGuire & Bavoil Weighted Blended OIT across WebGL2 and WebGPU with strict `fp16` numerical stability.
- **Non-Goals**:
  - Multi-pass exact depth peeling or unbounded per-pixel A-buffers.

## Architecture & Decisions

### 1. Preserving MSAA on Destination-Reading Blends (`device.ts`, `blend.ts`)

- Remove `const multisampling = readers.length ? 0 : samples` in `packages/backends/render-pixi/src/three/device.ts:751`; always keep `picture.linear` at `samples`.
- When `readers.length > 0` and `samples > 0`:
  - Allocate a single-sample resolve target `picture.destinationResolve` (`width x height`, same `type` as `picture.linear`, `depthBuffer: false`, tracked in `PhysicalResourceLedger`).
  - At each destination-reader barrier inside `bindDestination` (`blend.ts:98-115`):
    - **WebGL2**: call `gl.bindFramebuffer(READ_FRAMEBUFFER, linearMsaaFbo)` -> `gl.bindFramebuffer(DRAW_FRAMEBUFFER, resolveFbo)` -> `gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, COLOR_BUFFER_BIT, NEAREST)` and bind `resolveTarget.texture` to `tkDestination`, restoring `linearMsaaFbo` for the reader draw.
    - **WebGPU**: run a 1-pass MSAA resolve render pass (or `RenderPassColorAttachment.resolveTarget`) into `picture.destinationResolve` and bind it to `dst`, resuming the multisampled `picture.linear` pass with `loadOp: "load"`.
- When `samples === 0`, retain the zero-extra-target `FramebufferTexture` copy path.

### 2. Roughness-Mipmapped Opaque Scene Pyramid (`device.ts`, `deviceGL.ts`, `deviceGPU.ts`)

- Trigger pyramid generation on a view only when either:
  - any visible `MeshPhysicalMaterial` has `transmission > 0`, or
  - any visible `@spatial` program declares `shader.spatial.colorLod` (`sceneColorLod`).
- Source input is the already-resolved single-pass opaque linear texture (`picture.opaque.texture`), avoiding a second opaque geometry pass (replacing Three.js's internal `WebGLRenderer` transmission re-render pass by setting `renderer.transmissionResolutionScale` / supplying the shared mipmapped transmission render target directly, and binding it for WebGPU `transmission` nodes as well).
- Downsample chain (5–6 mip levels, capped by `floor(log2(max(w, h)))`):
  - Use a 4-tap dual Kawase / 9-tap tent blur per mip transition in linear HDR (`RGBA16F`), clamping negative values and guarding extreme `fp16` peaks before blur to prevent rectangular firefly artifacts in frosted glass.
  - On `Surface3D`, expose optional physical transmission fields (`transmission`, `ior`, `thickness`, `attenuationColor`, `attenuationDistance`) so authored primitives and slot overrides match glTF `KHR_materials_transmission` + `KHR_materials_volume` seamlessly.
- In `@takten/build/src/shaders/{check,emit}.ts`, add `sceneColorLod(uv, lod)` lowering to `textureLod(tkColor, uv, clamp(lod, 0.0, tkColorMaxLod))` in GLSL ES 3.00 and `textureSampleLevel(tkColor, tkColorSampler, uv, clamp(lod, 0.0, tkColorMaxLod))` in WGSL.

### 3. Opt-In Weighted Blended OIT (WBOIT)

- Expose an opt-in view policy `transparency: "sorted" | "wboit"` (default `"sorted"`, configurable per `Camera3D` / view options) and per-material opt-out when exact ordered composition is required.
- Qualification predicate for the WBOIT pass (matching Three.js `0.188.0` `OITPassNode` semantics):
  - `material.transparent === true`, standard `NormalBlending` (or premultiplied over), `transmission === 0`, and NOT in `destinationMode` (`Multiply`/`Subtract`).
- Targets & blend states (allocated lazily per view when WBOIT is enabled and at least one qualifying mesh is visible):
  - **Target 0 (`accum`)**: `RGBA16F` (cleared to `(0, 0, 0, 0)`), blend `SRC = ONE, DST = ONE`, equation `ADD`.
  - **Target 1 (`revealage`)**: `R8` (or `RGBA8` fallback if `R8` is non-renderable on a WebGL2 host; cleared to `1.0`), blend `SRC = ZERO, DST = ONE_MINUS_SRC_COLOR` (writing `alpha` to `.r`).
  - Share the opaque depth attachment (depth test ON, depth write OFF) so opaque geometry cleanly occludes WBOIT fragments.
- Depth-alpha weight function (evaluated in `precision highp float;`):
  ```glsl
  float z = abs(viewZ);
  float w = alpha * clamp(10.0 / (1e-5 + pow(z / 5.0, 2.0) + pow(z / 200.0, 6.0)), 1e-2, 3e3);
  ```
  Wait: guard `z / 200.0` before `pow(..., 6.0)` by clamping `min(z, 2000.0)` so `pow` never overflows `fp32` on distant sky-scale particles, and avoid `pow(x, 6.0)` with explicit `float z2 = (z / 5.0); float z6 = (min(z, 1000.0) / 200.0); float z6_2 = z6 * z6; float denom = 1e-5 + z2 * z2 + z6_2 * z6_2 * z6_2;` (faster, exact, no `pow()` domain hazards!).
  - Output `outAccum = vec4(color.rgb * alpha, alpha) * w;` (or unassociated `color.rgb` times `w` when already premultiplied — strictly accounting for `material.premultipliedAlpha` so straight and premultiplied sources match identically!).
  - Output `outReveal = vec4(alpha, 0.0, 0.0, 0.0);`
- **Resolve pass** onto `picture.linear` (blended with `SRC = ONE_MINUS_SRC_ALPHA, DST = SRC_ALPHA` or premultiplied `SRC = ONE, DST = SRC_ALPHA`):
  - If `revealage >= 1.0 - 1e-4`, discard / return transparent zero.
  - `vec3 averageColor = accum.rgb / max(accum.a, 1e-4);`
  - Composite `outColor = vec4(averageColor * (1.0 - revealage), 1.0 - revealage)` using standard premultiplied-over blending over `picture.linear`.
- **Backend paths**:
  - **WebGPU**: leverage Three.js `0.188.0` `OITPassNode` / TSL `mrt({ accum, reveal })` architecture integrated with `SpatialDevice`.
  - **WebGL2**: `WebGLRenderTarget` with `{ count: 2 }` MRT and per-attachment blend state (`gl.blendFunci(0, ONE, ONE)`, `gl.blendFunci(1, ZERO, ONE_MINUS_SRC_COLOR)` — standard in WebGL2 / `EXT_draw_buffers_indexed`; if `EXT_draw_buffers_indexed` is absent on a mobile WebGL2 host, fall back cleanly to a 2-pass accum-then-reveal or sorted transparency with diagnostic reporting!).

## Risks / Trade-offs

- **WebGL2 per-attachment blend state availability (`OES_draw_buffers_indexed`)**: Core WebGL2 supports MRT (`drawBuffers`) but per-buffer `blendFunci` requires `OES_draw_buffers_indexed`. Check `gl.getExtension("OES_draw_buffers_indexed")` in `gpuCaps`: when present, use single-pass MRT; when absent, fall back cleanly to either two lightweight passes (accum then revealage) or deterministic sorted transparency based on tier capability, never issuing invalid GL calls.
- **Destination-resolve bandwidth on many `Multiply` meshes**: Resolving MSAA per reader is expensive if 50 separate `Multiply` decals draw individually. Batch consecutive non-overlapping `Multiply` readers when possible, and document the barrier cost in diagnostics.
