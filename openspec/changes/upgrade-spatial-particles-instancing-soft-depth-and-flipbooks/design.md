# Design: Instanced 3D Particles, Soft Depth Fade, Flipbooks, and Lit Smoke

## Context

In `packages/backends/render-pixi/src/three/particleOutputs.ts:318-322`, `batch` is only true when `binding.kind === "mesh" && binding.opacity === undefined && !binding.material && !binding.blend`. Every translucent billboard, quad, beam, and opacity-fading mesh goes to `this.blended()` (`lines 436-517`), which creates one Three.js `Mesh` per live particle and acquires a separate `Material` sample per distinct `(color, opacity)` pair! Moreover, particles have zero depth-buffer fade, no flipbook sub-UV animation, no velocity stretching, and no camera-facing centerline ribbon expansion.

## Goals / Non-Goals

- **Goals**:
  - Collapse standard blended `billboard`, `quad`, and `mesh` emitters into 1 pooled `InstancedMesh` per emitter (respecting camera-specific billboard orientation and back-to-front ordering).
  - Add smooth soft-particle depth fading reusing the single-pass opaque depth buffer (`unify-spatial-pipeline-parity-and-single-pass-opaque`).
  - Add native sub-UV flipbook + optional flow-map frame cross-fading and velocity-stretched billboards.
  - Add camera-facing centerline ribbons and wrap/forward-scatter lit smoke shading.
- **Non-Goals**:
  - Replacing WebGPU compute particles (`packages/backends/render-pixi/src/compute/`), though WebGPU compute billboards can share the same soft-depth & flipbook fragment module.

## Architecture & Decisions

### 1. Pooled Instanced Blended Particle Buffers (`particleOutputs.ts`, `materials.ts`)

- For any standard `billboard`, `quad`, or `mesh` binding without a custom `@spatial` program and without `Multiply`/`Subtract` destination reads:
  - Maintain one pooled `InstancedMesh` per binding (power-of-two capacity hysteresis, `DynamicDrawUsage`, tracked in `PhysicalResourceLedger`).
  - Attach compact per-instance attributes on the shared instanced `BufferGeometry`:
    - `instanceMatrix` (`mat4` — for `mesh` and `quad`, full TRS; for `billboard` / `velocityStretched`, encode world center `(x, y, z)`, size `(w, h)`, roll `angle`, and velocity vector `(vx, vy, vz)` or compute camera-aligned orientation right inside the vertex shader using `cameraRight`/`cameraUp`/`cameraPosition` so a SINGLE instanced buffer serves multiple simultaneous cameras cleanly without rewriting matrices per view!).
    - `tkParticleColor` (`vec4` float / normalized `u8x4` — linear/sRGB tint RGB + per-particle opacity A, eliminating per-opacity `Material` proliferation in `Surfaces.acquire`!).
    - `tkParticleFrame` (`vec2` — fractional flipbook frame index + optional soft-fade / custom fade scalar).
  - **Ordering per camera**:
    - When the view uses WBOIT (`add-transmission-pyramid-wboit-and-msaa-blend-preservation`) or additive blending (`BlendMode.Add`), render instances directly in emitter row order with ZERO CPU sorting!
    - When the view uses sorted `NormalBlending`, sort a reusable scratch index array (`Uint32Array`) by view-space Z (back-to-front, tie-breaking deterministically by particle row index) and write sorted instance attributes (or an instanced indirection buffer) with zero heap allocations per frame.
  - Custom `@spatial` particle programs and `Multiply`/`Subtract` readers retain their individual barrier submission path cleanly.

### 2. Velocity-Stretched Billboards & Camera-Facing Centerline Ribbons

- **Vertex-shader billboard expansion** (both `camera` and `velocityStretched`):
  - `camera` mode: expand local quad `(-0.5..0.5)` along rotated `cameraRight` and `cameraUp` in world/view space.
  - `velocityStretched` mode: project world velocity `V` onto the camera plane (`vScreen = V - dot(V, viewDir) * viewDir`); if `length(vScreen) < 1e-4`, fall back to `cameraUp` with length clamped to `minLength`; otherwise align quad major axis with `normalize(vScreen)` and set length `max(minLength, size.y + length(vScreen) * stretchScale)`.
- **Camera-facing centerline ribbons**:
  - When a `ribbon` or `strip` binding supplies `width` instead of explicit `edge`, store centerline position `(x, y, z)`, ribbon tangent `(tx, ty, tz)`, and signed half-width `(+/- 0.5 * width)` in dynamic vertex attributes; the vertex shader computes `side = normalize(cross(tangent, normalize(cameraPos - pos)))` (with finite fallback if parallel) and offsets `pos + side * signedHalfWidth` per camera! That allows one ribbon geometry upload to face multiple cameras simultaneously.

### 3. Soft Particles (Opaque Depth-Buffer Fade)

- Whenever any visible particle binding sets `softDepthRange > 0`, mark the view as requiring single-pass opaque depth capture (`depth = true` in `device.ts:794`).
- Bind `picture.opaque.depthTexture`, `tkInverseProjection`, and `uSoftDepthRange` (`1.0 / softDepthRange`):
  - Reconstruct scene linear depth `sceneViewZ` and particle linear depth `partViewZ` in `precision highp float;` using the unified projection-inverse helper (identical across WebGL2 standard-Z `[0..1] -> [-1..1]` and reversed-Z `[1..0]`).
  - Compute `float fade = clamp((partViewZ - sceneViewZ) * invSoftDepthRange, 0.0, 1.0);` (smoothstep / quadratic S-curve `fade = fade * fade * (3.0 - 2.0 * fade)` for natural falloff) and multiply into alpha (and into RGB for premultiplied/additive particles so additive glows also fade cleanly without leaving bright halos!).
- If `captures >= effectLimits[tier].scenePasses` skips opaque depth capture, bind a sentinel `invSoftDepthRange = 0.0` so `fade = 1.0` cleanly without sampling an invalid depth texture.

### 4. Sub-UV Flipbook Cross-Fade, Flow-Map Blending & Lit Smoke

- **Flipbook UV math** (evaluated in `precision highp float;`):
  - Given `cols`, `rows`, fractional `frame = clamp(tkParticleFrame.x, 0.0, float(cols * rows - 1))`:
  - `f0 = floor(frame)`, `f1 = min(f0 + 1.0, maxFrame)`, `t = fract(frame)`.
  - Compute tile UVs with half-texel inset (`inset = 0.5 / textureSize`) so bilinear filtering never bleeds across adjacent atlas tiles.
  - When `flowMap` is bound (`flowStrength > 0`): sample flow vector `flow = (texture(tkFlowMap, uv0).rg * 2.0 - 1.0) * flowStrength`; sample frame `f0` at `uv0 - flow * t` and frame `f1` at `uv1 + flow * (1.0 - t)`, then `mix(c0, c1, t)`.
- **Wrap + Forward-Scatter Lit Smoke** (when `lit: true` and `wrap > 0` or `forwardScatter > 0`):
  - Replace harsh `max(dot(N, L), 0.0)` with energy-conserving wrap diffuse `max(0.0, (dot(N, L) + wrap) / ((1.0 + wrap) * (1.0 + wrap)))` plus Henyey-Greenstein forward scattering `hgPhase(dot(V, -L), g) * forwardScatter` scaled by primary directional light radiance (and shadow visibility when `receiveShadow` is enabled).

## Risks / Trade-offs

- **Bounding sphere for vertex-shader billboards**: Because billboard vertices expand around the particle center in the vertex shader, compute the `InstancedMesh` bounding sphere by expanding each particle's world position by `max(size.x, size.y, stretchLength)` so frustum culling never clips large billowing smoke clouds.
- **Additive vs premultiplied soft fade**: Additive particles (`BlendMode.Add`) ignore destination alpha; multiplying `fade` into BOTH `rgb` and `a` guarantees additive fire/sparks fade smoothly into floors instead of keeping full brightness until the depth test clips them.
