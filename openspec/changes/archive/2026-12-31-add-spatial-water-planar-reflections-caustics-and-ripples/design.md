# Design: Planar Reflections, Water3D Optics, Caustics, and Interactive Ripples

## Context

Takten currently lacks both general planar reflections (needed for mirrors, marble floors, and calm water) and a unified physical water surface pipeline. Because single-pass opaque depth (`unify-spatial-pipeline-parity-and-single-pass-opaque`) and the roughness-mipmapped opaque pyramid (`add-transmission-pyramid-wboit-and-msaa-blend-preservation`) are already in place, `Water3D` can perform refractive underwater optics, caustics, and shoreline foam without extra opaque scene passes.

## Goals / Non-Goals

- **Goals**:
  - Implement `PlanarReflection3D` with Lengyel oblique near-plane clipping across standard-Z and reversed-Z.
  - Implement `Water3D` with deterministic Gerstner waves, foreground-rejected Beer-Lambert refraction, seabed caustics, shoreline foam, and Fresnel reflection compositing.
  - Implement optional CFL-stable 2D wave-equation interactive ripples (`WaterDisturber3D`).
- **Non-Goals**:
  - 3D fluid particle/Eulerian liquid simulation or recursive mirror-in-mirror reflections.

## Architecture & Decisions

### 1. `PlanarReflection3D` & Oblique Near-Plane Clipping (Lengyel 2007)

- Define `PlanarReflection3D` in `packages/features/graphics3d/src/components.ts`:
  - `resolutionScale: f32(0.5)` (`0.25..1.0`), `clipBias: f32(0.01)`, `layerMask`, `blur: f32(0)`, `maxDistance`, `priority`.
- Per-view budget: `low: 0` (falls back to `ReflectionProbe3D` / IBL), `medium: 1`, `high: 2` highest-priority visible planar reflectors.
- Virtual camera construction:
  - Reflect main camera world position and basis across the reflector plane `(N, d)` (note: reflection flips handedness, so invert front-face culling during the planar pass or use non-mirroring right-handed reflection + flipped X UV; flipping winding cleanly via renderer front-face state or mirrored projection keeps normal-map handedness and shadows valid!).
  - Transform reflector plane `(N, d + clipBias)` into reflected camera view space -> `C = vec4(nx, ny, nz, nd)`.
  - **Standard-Z (`[-1, 1]`) Lengyel formula**: compute clip-space opposite corner `Q = P^-1 * vec4(sign(C.x), sign(C.y), 1.0, 1.0)`; replace row 2 of projection matrix with `C * (2.0 / dot(C, Q)) - vec4(0, 0, 1, 0)`.
  - **Reversed-Z (`[1, 0]`) oblique formula**: compute `Q = P^-1 * vec4(sign(C.x), sign(C.y), 0.0, 1.0)` (mapping far plane at `z = 0` cleanly while tilting the near plane `z = w` onto `C`); guard `abs(dot(C, Q)) > 1e-6` so edge-on grazing views never produce singular projections!
  - Hide all `PlanarReflection3D` receivers during planar reflection passes to prevent recursion.

### 2. `Water3D` Deterministic Gerstner Waves & Underwater Optics

- Shared deterministic wave evaluator in `packages/math/src/waves.ts` (using `@takten/math` trig — NEVER native `Math.sin`/`Math.cos` — so gameplay buoyancy queries stay bitwise deterministic across browsers/platforms!):
  - Up to 4–8 directional Gerstner wave octaves `(dirX, dirZ, amplitude, wavelength, steepness, speed)` where total steepness is normalized `<= 0.9` so crests never self-intersect into loops.
  - Vertex shader computes exact displaced position `P` and analytic partial derivatives `dP/dx`, `dP/dz` -> `N = normalize(cross(dP/dz, dP/dx))` in `highp`.
- **Foreground-Rejected Underwater Refraction**:
  - Sample dual animated normal detail maps + ripple heightfield derivatives -> compute perturbed screen UV `refractUV = screenUV + N_view.xy * refractStrength * clamp(rawDepthGap, 0.0, 1.0)`.
  - **Critical artifact guard**: sample opaque linear depth at `refractUV`. If `refractLinearZ < waterLinearZ` (meaning `refractUV` landed on a foreground object standing IN FRONT of the water!), immediately reject the offset and revert to `screenUV`!
  - Compute optical water thickness `waterDepth = max(0.0, seabedLinearZ - waterLinearZ)`.
  - Apply Beer-Lambert transmittance: `vec3 transmittance = exp(-waterDepth * absorptionCoeff);`
  - Sample opaque color pyramid at `refractUV` with roughness LOD proportional to `turbidity * waterDepth`, tinting submerged scene by `transmittance` and blending toward `deepScatterColor` by `1.0 - transmittance`.
- **Depth-Reconstructed Underwater Caustics**:
  - Reconstruct seabed world position `seabedWorldPos` from `(refractUV, seabedDepth)` via inverse view-projection in `highp`.
  - Evaluate two counter-scrolling procedural Voronoi / dual-phase normal-refraction caustic fields projected along primary directional light direction onto `seabedWorldPos`, attenuated by `exp(-waterDepth * causticFalloff)` and directional shadow/facing dot product.
- **Shoreline Foam & Fresnel Reflections**:
  - Depth-gap foam factor `smoothstep(foamDepth, 0.0, waterDepth)` modulated by scrolling world-space foam noise + wave-crest Jacobian foam.
  - Blend underwater refracted color with reflection color (`PlanarReflection3D` -> Hi-Z SSR -> `ReflectionProbe3D` -> `Environment3D`) via Schlick Fresnel (`F0 = 0.02` for water `IOR = 1.333`).

### 3. Interactive 2D Wave-Equation Ripples (`WaterDisturber3D`)

- Optional `256 x 256` ping-pong `RG16F` heightfield (`R = current height`, `G = previous height`) snapped to discrete texel steps around the camera (translating UV offset cleanly when camera shifts so old ripples don't slide with the camera!).
- Each presentation frame (fixed sub-step `<= 1/60 s`, CFL condition `c^2 * dt^2 / dx^2 <= 0.24`):
  - `h_next = damping * (2.0 * h_curr - h_prev + c2 * (hL + hR + hU + hD - 4.0 * h_curr)) + impulse;`
  - Clamp `h_next` to `[-1.0, 1.0]` to guarantee finite stability under dense overlapping splashes.
  - Water fragment shader derives ripple normal gradient via 4 central-difference taps (`(hL - hR, hD - hU)`) blended smoothly to zero near the ripple domain border.

## Risks / Trade-offs

- **Planar reflection draw-call cost**: A full-resolution planar reflection doubles scene draw calls. Default to `resolutionScale = 0.5`, skip small distant props via `maxDistance` / `layerMask`, and disable planar passes automatically on `low` tier (falling back to `ReflectionProbe3D`/IBL).
- **Front-face winding on reflected cameras**: Reflections invert triangle handedness (`det < 0`). Ensure Three.js WebGL2 (`gl.frontFace(gl.CW)`) and WebGPU (`frontFace: "cw"` / inverted scale handling) render reflected geometry without inside-out culling or flipped shadows.
