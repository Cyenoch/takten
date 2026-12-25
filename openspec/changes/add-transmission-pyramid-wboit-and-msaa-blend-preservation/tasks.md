## 1. MSAA Preservation on Destination-Reading Blends

- [ ] 1.1 Remove the `readers.length ? 0 : samples` MSAA disable in `packages/backends/render-pixi/src/three/device.ts` and allocate a pooled single-sample resolve target (`picture.destinationResolve`) tracked in `PhysicalResourceLedger`.
- [ ] 1.2 Update `packages/backends/render-pixi/src/three/blend.ts`, `deviceGL.ts`, and `deviceGPU.ts` to resolve multisampled `picture.linear` via `blitFramebuffer` (WebGL2) / resolve pass (WebGPU) at each destination-reader barrier; verify opaque geometry stays MSAA-antialiased alongside `Multiply`/`Subtract` blends.

## 2. Roughness-Mipmapped Opaque Scene Pyramid & Transmission

- [ ] 2.1 Add optional physical transmission fields (`transmission`, `ior`, `thickness`, `attenuationColor`, `attenuationDistance`) to `Surface3D` in `packages/features/graphics3d/src/components.ts` and `materials.ts`; regenerate docs (`bun run docs`).
- [ ] 2.2 Implement the linear HDR Kawase/tent opaque mip-pyramid pass in `packages/backends/render-pixi/src/three/` reusing the single-pass opaque capture, wiring Three.js `transmission` materials without a duplicate opaque pass and adding `sceneColorLod(uv, lod)` lowering in `packages/tools/build/src/shaders/{check,emit}.ts`.
- [ ] 2.3 Add pixel tests confirming roughness-proportional background blur and Beer-Lambert volume attenuation on frosted glass across WebGL2 and WebGPU, and zero mip-pyramid work when unused.

## 3. Opt-In Weighted Blended Order-Independent Transparency (WBOIT)

- [ ] 3.1 Detect `OES_draw_buffers_indexed` in `packages/backends/render-pixi/src/gpuCaps.ts`, expose view transparency mode (`"sorted" | "wboit"`), and implement WBOIT MRT accumulation/revealage + resolve passes across WebGL2 (with `precision highp float;` and `fp16`-safe polynomial weight) and WebGPU (`OITPassNode`/MRT).
- [ ] 3.2 Route transmissive and `Multiply`/`Subtract` materials cleanly outside WBOIT onto ordered passes, with deterministic fallback when MRT/float capabilities are unavailable.
- [ ] 3.3 Add visual/regression tests verifying intersecting translucent shells composite identically across camera orbit angles without `NaN`/`Inf` at extreme depths, and run `bun run check` + `bun run test`.
