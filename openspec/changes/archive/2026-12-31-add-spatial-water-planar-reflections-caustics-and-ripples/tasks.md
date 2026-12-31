## 1. PlanarReflection3D & Oblique Near-Plane Clipping

- [x] 1.1 Define `PlanarReflection3D` in `packages/features/graphics3d/src/components.ts` and implement mirrored camera + Lengyel oblique near-plane projection math for both standard-Z and reversed-Z projections in `packages/backends/render-pixi/src/three/` with recursion prevention, inverted-winding safety, and `PhysicalResourceLedger` tracking.
- [x] 1.2 Add WebGL2/WebGPU pixel tests verifying behind-plane geometry is clipped cleanly, overhead geometry reflects accurately, and facing mirrors never recurse infinitely.

## 2. Water3D Optics, Gerstner Waves, Caustics & Foam

- [x] 2.1 Implement the shared deterministic Gerstner wave height/normal evaluator in `packages/math` (using `@takten/math` trig) and define `Water3D` + `WaterDisturber3D` in `packages/features/graphics3d/src/components.ts`; regenerate docs (`bun run docs`).
- [x] 2.2 Implement `Water3D` shaders (`precision highp float;`) across WebGL2 and WebGPU with Gerstner displacement, foreground-rejected screen-space refraction over the opaque mip pyramid, Beer-Lambert depth absorption, depth-reconstructed underwater caustics, shoreline foam, and Schlick Fresnel reflection compositing.
- [x] 2.3 Implement the camera-centered snapped `256x256` `RG16F` CFL-clamped 2D wave-equation ripple ping-pong pass driven by `WaterDisturber3D` entities.
- [x] 2.4 Add cross-backend tests verifying CPU/GPU Gerstner elevation parity, zero foreground smear into water refraction, bounded ripple stability over 1000 frames, and `bun run check` + `bun run test` passing.

The project owner accepted the last verification item on the strength of the targeted runs in [verification.md](verification.md). Workspace-wide checks run separately on the integrated revision.
