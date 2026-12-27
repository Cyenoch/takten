## 1. Depth-Stencil Attachments, Stencil Cutaway & X-Ray Silhouettes

- [ ] 1.1 Add lazy `DEPTH24_STENCIL8` / `depth24plus-stencil8` allocation and bit-mask partitioning (`0x0F` cutaway, `0x10` silhouette, `0x40` SSS) to `packages/backends/render-pixi/src/three/device.ts`, `deviceGL.ts`, and `deviceGPU.ts`.
- [ ] 1.2 Implement true hardware stencil masking for `Cutaway3D.mode: "stencil"` in `packages/backends/render-pixi/src/three/cutaway.ts` (removing the unconditional throw) and define `Silhouette3D` for occluded X-ray overlays; verify both on WebGL2 and WebGPU.

## 2. Jump Flood Algorithm (`Outline3D`) & Depth-Normal Edge Ink

- [ ] 2.3 Render a two-pixel visible silhouette shadow from opaque surface coverage. Compare overlapping parts, opaque obstruction, cutouts, instances, rendering cost and actual Suncrest actors on both browser renderers.
- [ ] 2.1 Define `Outline3D` in `packages/features/graphics3d/src/components.ts` and implement the float-coordinate JFA seed, `O(log2(width))` jump-flood, and antialiased resolve passes in `packages/backends/render-pixi/src/three/` across WebGL2 and WebGPU.
- [ ] 2.2 Implement opt-in grazing-angle-compensated depth-normal Sobel/Roberts-Cross stylized ink edge detection sharing the unified depth-normal prepass.

## 3. Stylized Toon PBR & Dynamic Surface Weather (`WeatherSurface3D`)

- [ ] 3.1 Add `Surface3D.kind: "toon"` (antialiased `fwidth` stepped/1D-ramp diffuse, `shadowTint`, stylized/anisotropic specular, Fresnel rim) and `WeatherSurface3D` (porosity wetness, raindrop ripples, upward snow accumulation, `Interior3D` indoor shelter attenuation) in `packages/features/graphics3d/src/components.ts` and `render-pixi`; regenerate docs (`bun run docs`).
- [ ] 3.2 Add cross-backend visual and regression tests covering stencil cutaway, occluded X-ray without self-overlap, multi-color JFA outlines up to 16 px, grazing-safe depth-normal edges, toon shadow reception, and wetness/snow weather modulation; run `bun run check` and `bun run test`.
