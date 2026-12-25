# Design

## Context

See `proposal.md` for motivation. Today:

- `packages/backends/render-pixi/src/three/lights.ts:121` returns `false` for every light other than `DirectionalLight`, leaving `SpotLight` and `PointLight` unable to honor `Light3D.castShadow`.
- `lights.ts:87-111` configures one single orthographic shadow frustum per directional light (`shadowSize × shadowSize`), with texel snapping in `snapDirectionalShadow()` but no multi-cascade splits, no caster extrusion behind the near slice, and no texel-scaled normal bias.
- `packages/backends/render-pixi/src/three/scene.ts:1614-1637` sorts all visible `PointLight` and `SpotLight` instances by `priority` and `intensity / distanceSquared(camera)` without culling bounded light spheres/cones against `this.frustum`.
- Installed Three.js `0.188.0` provides `CSMShadowNode` for `WebGPURenderer`, while its WebGL addon `CSM.js:417-418` mutates global `ShaderChunk.lights_fragment_begin` and `ShaderChunk.lights_pars_begin`, which would collide with `packages/backends/render-pixi/src/three/atmosphere.ts:66` and leak state across views.

## Goals / Non-Goals

**Goals:**

- Provide crisp near-to-far directional shadows across open 3D vistas with Practical Split Scheme CSM (1–4 cascades by quality tier), pancake caster extrusion, world-texel snapping, texel-scaled normal-offset bias and smooth split blending.
- Honor `Light3D.castShadow` on `SpotLight` (and opt-in `PointLight` on `high`) under bounded per-tier shadow budgets.
- Cull bounded local lights against the camera frustum before enforcing per-view light caps.
- Maintain strict WebGL2 and WebGPU parity and multi-view isolation without mutating Three.js global `ShaderChunk` tables.

**Non-Goals:**

- Global illumination lightmaps, virtual shadow maps or compute-clustered light culling grids.
- Changes to ECS simulation determinism or 2D builds.

## Decisions

### Package ownership and schema

- `@takten/graphics3d` adds optional versioned directional-shadow cascade controls to `Light3D` (`shadowCascades: u8(0)` where `0` selects the tier default, `shadowSplitLambda: f32(0.75)`, `shadowCascadeBlend: f32(0.1)`, `shadowCasterMargin: f32(40)`), with schema migration preserving single-frustum defaults when `shadowCascades === 1` and regenerating docs.
- `@takten/render` adds per-tier shadow caps to `quality.ts`:
  - `low`: max 1 directional cascade (1024px when `lowShadow` is true), 0 local shadow casters.
  - `medium`: up to 2–3 directional cascades (1024px each), up to 2 local spot shadow casters (512px each).
  - `high`: up to 4 directional cascades (1024px–2048px each), up to 4 local shadow casters (1024px spot / 512px point cubemap).
- `@takten/render-pixi` owns cascade frustum computation, WebGL2/WebGPU shadow binding, frustum-aware light culling, memory accounting (`measure.ts`), and pixel tests (`pixels/`).

### Practical Split Scheme, stabilization and pancake extrusion

- Given camera `(near, shadowFar)` and cascade count $N \in [1, 4]$:
  - Split distance $d_i = \text{lerp}(near + (shadowFar - near) \cdot (i/N),\ near \cdot (shadowFar / near)^{i/N},\ \lambda)$ for $i = 1 \dots N$.
  - For each cascade $i$:
    1. Fit a bounding sphere around the 8 world-space corners of frustum slice $[d_{i-1}, d_i]$. Using the sphere radius $R_i$ (instead of rotating tight AABB extents) guarantees that cascade orthographic width/height stays constant as the camera rotates—eliminating rotation-induced texel swimming.
    2. Project the sphere center into light space and snap `(x, y)` to multiples of `texelSize_i = (2 * R_i) / mapSize`.
    3. **Pancake extrusion**: push the cascade light camera's near plane backward by `shadowCasterMargin` (and clamp caster vertices behind the cascade near plane to the near plane in the shadow depth pass when supported, or extend near plane by `shadowCasterMargin`) so tall occluders between the sun and camera slice never clip out.
    4. **Texel-scaled normal bias**: scale normal-offset bias proportionally to `texelSize_i / texelSize_0` (modulated by `sqrt(1 - (N·L)^2)`) so distant cascades eliminate shadow acne without detaching near foreground contact shadows.
    5. **Smooth border blend**: within the last `shadowCascadeBlend` fraction of slice $i$, blend linearly between cascade $i$ and cascade $i+1$ (at most 2 shadow evaluations inside the narrow transition band; 1 everywhere else).

### WebGL2 vs WebGPU implementation without global ShaderChunk mutation

- **WebGL2**: Do **not** use Three's addon `CSM.js` (because `_injectInclude()` overwrites global `ShaderChunk`). Instead, manage a dedicated cascade `WebGLArrayRenderTarget` (`sampler2DArrayShadow` or per-cascade depth textures on hosts without array-shadow comparison) owned per directional shadow light + view, and inject cascade selection + normal bias + border blend strictly via per-material `onBeforeCompile` (composed cleanly alongside `Atmosphere` `tkShadowWeight()` and `@spatial pbr` surface programs, keyed in `customProgramCacheKey`).
- **WebGPU**: Use Three.js `0.188.0`'s native `CSMShadowNode` (or unified `texture_depth_2d_array` comparison sampler TSL node) bound directly to the `DirectionalLight.shadow`, inheriting the exact same split array, snapped bounding-sphere matrices and blend width so WebGL2 and WebGPU produce identical shadow boundaries.

### Frustum-culled local light admission and local shadows

- In `SpatialScene.prepareView`:
  1. For each visible `PointLight` with `distance > 0`, test `Sphere(light.position, light.distance)` against `this.frustum` (`frustum.intersectsSphere`).
  2. For each visible `SpotLight` with `distance > 0`, compute the tight bounding sphere of its cone `(position, direction, distance, angle)` and test `frustum.intersectsSphere`.
  3. Lights failing the frustum test are disabled before ranking against the `4 / 8 / 16` tier cap (`omittedLights` reports culled/over-budget diagnostics distinctly).
  4. Among admitted visible lights with `castShadow === true`, grant shadow maps to the top `localShadowLimit` lights sorted by `(priority desc, screenImportance desc, domain, entity)`. Reset `light.castShadow = false` on non-admitted lights so Three allocates no shadow targets for them, and track active local shadow map bytes in `measure.ts`.

## Risks / Trade-offs

- **Multi-cascade shadow draw calls on mobile WebGL2** → Cap `low` tier at 1 cascade and `medium` at 2 cascades (1024px), cull casters per cascade frustum using each slice's bounding sphere, and reuse existing `VisibilityRange3D.shadowFar` cutoffs so distant casters skip near cascades.
- **PointLight cubemap shadow cost (6 faces)** → Keep `PointLight` shadows strictly opt-in on `high` tier within the local caster budget; prioritize 1-pass `SpotLight` shadows on `medium` and `high`.
- **Shader variant count on WebGL2** → Key CSM shader variant only by `(cascadeCount, blendEnabled)` (at most 4 small buckets) and pass split distances and matrices as uniforms so moving cameras or changing `shadowFar` never recompiles shaders.

## Migration Plan

1. Add frustum culling for bounded `PointLight` and `SpotLight` volumes in `scene.ts` with unit tests verifying behind-camera lights never evict foreground lights.
2. Add bounded local `SpotLight` / `PointLight` shadow admission in `lights.ts`, `scene.ts` and `measure.ts`.
3. Add versioned `Light3D` cascade controls with migration and docs (`bun run docs`), and implement isolated per-material WebGL2 CSM + WebGPU `CSMShadowNode` parity with stabilization, caster margin and transition blending.
4. Qualify with grazing/wide-valley shadow pixel checks (sub-texel camera motion, tall behind-near caster, cascade blend, multi-view isolation and local shadow priority) on WebGL2 and WebGPU.
