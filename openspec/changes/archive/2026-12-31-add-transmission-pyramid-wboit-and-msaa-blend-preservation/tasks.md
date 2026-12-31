## 1. MSAA Preservation on Destination-Reading Blends

- [x] 1.1 Remove the `readers.length ? 0 : samples` MSAA disable in `packages/backends/render-pixi/src/three/device.ts` and allocate a pooled single-sample resolve target (`picture.destinationResolve`) tracked in `PhysicalResourceLedger`.
- [x] 1.2 Update `packages/backends/render-pixi/src/three/blend.ts`, `deviceGL.ts`, and `deviceGPU.ts` to resolve multisampled `picture.linear` via `blitFramebuffer` (WebGL2) / resolve pass (WebGPU) at each destination-reader barrier; verify opaque geometry stays MSAA-antialiased alongside `Multiply`/`Subtract` blends.

## 2. Roughness-Mipmapped Opaque Scene Pyramid & Transmission

- [x] 2.1 Add optional physical transmission fields (`transmission`, `ior`, `thickness`, `attenuationColor`, `attenuationDistance`) to `Surface3D` in `packages/features/graphics3d/src/components.ts` and `materials.ts`; regenerate docs (`bun run docs`).
- [x] 2.2 Implement the linear HDR Kawase/tent opaque mip-pyramid pass in `packages/backends/render-pixi/src/three/` reusing the single-pass opaque capture, wiring Three.js `transmission` materials without a duplicate opaque pass and adding `sceneColorLod(uv, lod)` lowering in `packages/tools/build/src/shaders/{check,emit}.ts`.
- [x] 2.3 Add pixel tests confirming roughness-proportional background blur and Beer-Lambert volume attenuation on frosted glass across WebGL2 and WebGPU, and zero mip-pyramid work when unused.

## 3. Opt-In Weighted Blended Order-Independent Transparency (WBOIT)

- [x] 3.1 Detect `OES_draw_buffers_indexed` in `packages/backends/render-pixi/src/gpuCaps.ts`, expose view transparency mode (`"sorted" | "wboit"`), and implement WBOIT MRT accumulation/revealage + resolve passes across WebGL2 (with `precision highp float;` and `fp16`-safe polynomial weight) and WebGPU (`OITPassNode`/MRT).
- [x] 3.2 Route transmissive and `Multiply`/`Subtract` materials cleanly outside WBOIT onto ordered passes, with deterministic fallback when MRT/float capabilities are unavailable.
- [x] 3.3 Add visual/regression tests verifying intersecting translucent shells composite identically across camera orbit angles without `NaN`/`Inf` at extreme depths, and run `bun run check` + `bun run test`.

## Verification evidence

- The spatial transparency group passed 51 checks on each of Chrome WebGL2, WebKit WebGL2 and WebKit WebGPU. Five camera angles and both submission orders produced matching intersecting-shell images within one channel value. Near and far planes retained both color channels at 0.05 m and 500 m for alpha 1/255 and 0.999. Fog, occlusion on the first frame, material opt-out and premultiplied coverage were checked on the rendered output.
- The 128 × 96 glass fixture generated six filtered levels from one opaque copy. It checked intermediate roughness, matched IOR, attenuation at two instance scales, explicit LOD bounds, concurrent depth sampling and offscreen release. A prepared GLB used separate transformed UV sets for transmission and thickness, shared 16 bytes of image data and peaked at four texture bindings. A third low-tier view retained its opaque backdrop on display and replay and recovered glass on the frame a slot became available.
- In a 96 × 96 view at 4× MSAA, weighted targets used 82,944 bytes on WebGL2 and 414,720 on WebGPU. The destination and opaque images used 73,728 bytes each. The filtered chain used 42,992 bytes including 18,432 bytes of scratch space. The material conversion used 1,364 bytes. Device loss retired all four resource IDs. The first restored frame reproduced the mixed pixel and resource totals. Disabling the effects returned targets, scratch and material textures to baseline.
- Chrome WebGL2 and WebKit WebGPU passed 32 and 33 AA checks, 62 and 63 particle checks, 41 blend checks each and 28 lens checks each. The 129 × 97 MSAA fixture preserved every unrelated silhouette pixel, refreshed one image for two ordered readers and released 100,104 bytes when the last reader moved outside the frustum. Both particle cameras submitted 200 instances in one weighted run and returned to two sorted runs at low quality.
- Targeted regression tests passed 486 tests in 40 files. The workspace-wide check and test commands are tracked separately by the integration run.
