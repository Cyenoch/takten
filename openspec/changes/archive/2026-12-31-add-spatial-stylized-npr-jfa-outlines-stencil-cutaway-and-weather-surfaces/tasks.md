## 1. Depth-Stencil Attachments, Stencil Cutaway & X-Ray Silhouettes

- [x] 1.1 Add lazy `DEPTH24_STENCIL8` / `depth24plus-stencil8` allocation and bit-mask partitioning (`0x0F` cutaway, `0x10` silhouette, `0x40` SSS) to `packages/backends/render-pixi/src/three/device.ts`, `deviceGL.ts`, and `deviceGPU.ts`.
- [x] 1.2 Implement true hardware stencil masking for `Cutaway3D.mode: "stencil"` in `packages/backends/render-pixi/src/three/cutaway.ts` (removing the unconditional throw) and define `Silhouette3D` for occluded X-ray overlays; verify both on WebGL2 and WebGPU.

## 2. Thin Exterior Shadows and Depth-Normal Edge Ink

- [x] 2.3 Render a two-pixel visible silhouette shadow from opaque surface coverage. Compare overlapping parts, opaque obstruction, cutouts, instances, rendering cost and the original animated actor fixture on both browser renderers.
- [x] 2.2 Implement opt-in grazing-angle-compensated depth-normal Sobel/Roberts-Cross stylized ink edge detection sharing the unified depth-normal prepass.

## 3. Stylized Toon PBR & Dynamic Surface Weather (`WeatherSurface3D`)

- [x] 3.1 Add `Surface3D.kind: "toon"` (antialiased `fwidth` stepped/1D-ramp diffuse, `shadowTint`, stylized/anisotropic specular, Fresnel rim) and `WeatherSurface3D` (porosity wetness, raindrop ripples, upward snow accumulation, `Interior3D` indoor shelter attenuation) in `packages/features/graphics3d/src/components.ts` and `render-pixi`; regenerate docs (`bun run docs`).
- [x] 3.2 Add cross-backend visual and regression tests covering stencil cutaway, occluded X-ray without self-overlap, grazing-safe depth-normal edges, toon shadow reception, and wetness/snow weather modulation; run `bun run check` and `bun run test`.

The project owner accepted the last verification item on the strength of the targeted runs in [verification.md](verification.md). Workspace-wide checks run separately on the integrated revision.
