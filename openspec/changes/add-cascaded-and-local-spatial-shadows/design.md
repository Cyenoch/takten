# Design

## Context

Before this change:

- `three/lights.ts` supported shadows only on directional lights, with a single texel-snapped orthographic frustum of side length `shadowSize`.
- `three/scene.ts` ranked all visible points and spots by priority and intensity divided by squared camera distance. Bright lights outside the view could displace foreground lights.
- Three.js 0.188.0's WebGL addon `CSM.js` overwrites global lighting chunks. Its WebGPU `CSMShadowNode` retains the first camera and computes its own fade width. The built-in sun shadow path fixes the cascade count at two. The engine needs view-specific splits and blend widths on both backends.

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

- `@takten/graphics3d` adds `shadowCascades: u8(0)`, `shadowSplitLambda: f32(0.75)`, `shadowCascadeBlend: f32(0.1)` and `shadowCasterMargin: f32(40)` to version 3 of `Light3D`. Zero cascades selects the tier default. Explicit counts are capped by the tier. Version 1 and 2 directional light records migrate to one map, retaining their authored light volume. Sparse overrides inherit the base value.
- `@takten/render` adds per-tier shadow caps to `quality.ts`:
  - `low`: max 1 directional cascade (1024px when `lowShadow` is true), 0 local shadow casters.
  - `medium`: up to 2 directional cascades (1024px each), up to 2 local spot shadow casters (512px each).
  - `high`: up to 4 directional cascades (1024px each, or 2048px for a single map), up to 4 local shadow casters (1024px spot / 512px point cubemap).
- `@takten/render-pixi` owns cascade frustum computation, WebGL2/WebGPU shadow binding, frustum-aware light culling, memory accounting (`measure.ts`), and pixel tests (`pixels/`).

### Practical Split Scheme, stabilization and pancake extrusion

- One map uses the authored orthographic light volume. For $N$ cascades ($2 \leq N \leq 4$), `near` is the view's near plane and `shadowFar` below is the smaller of the light's maximum depth and the camera shadow distance (defaulting to the camera far plane).
  - Split distance $d_i = \text{lerp}(near + (shadowFar - near) \cdot (i/N),\ near \cdot (shadowFar / near)^{i/N},\ \lambda)$ for $i = 1 \dots N$.
  - For each cascade $i$:
    1. Include the previous slice's blend region. Fit a sphere centered at the mean of all eight corners of this symmetric perspective or orthographic slice. Its radius $R_i$ is the length of the far corner's offset from the center plus a filter and snapping guard band. The orthographic width and height stay constant as the camera rotates.
    2. Project the sphere center into light space and snap `(x, y)` to multiples of `texelSize_i = (2 * R_i) / mapSize`.
    3. Project both end rectangles onto the light direction. Extend the light-facing plane by `shadowCasterMargin` world units to include tall occluders outside the slice.
    4. **Texel-scaled normal bias**: scale normal-offset bias proportionally to `texelSize_i / texelSize_0` (modulated by `sqrt(1 - (N·L)^2)`) so distant cascades eliminate shadow acne without detaching near foreground contact shadows.
    5. **Smooth border blend**: within the last `shadowCascadeBlend` fraction of slice $i$, blend linearly between cascade $i$ and cascade $i+1$ (at most 2 shadow evaluations inside the narrow transition band; 1 everywhere else).

### WebGL2 vs WebGPU implementation without global ShaderChunk mutation

- WebGL2 uses Three's `LightShadow` viewport, camera and frustum hooks to render a 2×1 or 2×2 atlas in the native shadow pass. A three-cascade atlas still allocates four tiles. `Atmosphere` composes the directional lookup with the material's `onBeforeCompile`, including custom `@spatial pbr` programs. The material resolves the current directional shadow slots by matrix identity and samples each light's own atlas with Three's PCF filter. Global shader chunks are shared read-only.
- WebGPU uses a `ShadowNode` subclass with one comparison depth array per light. Three owns pass state and caster materials. Each layer uses the same fitted camera as WebGL2. The TSL lookup applies the same depth slices, normal offset, linear overlap and camera fade. Single maps use Three's shadow node with a distance-aware PCF filter.
- Each view refits and refreshes the shared light target, including repeated draws of a camera in the same frame. A tier or count change replaces incompatible targets. Frame-end cleanup releases maps unused by all views. The target audit counts allocated atlas attachments, array layers and cube faces.

### Frustum-culled local light admission and local shadows

- In `SpatialScene.prepareView`:
  1. For each visible `PointLight` with `distance > 0`, test `Sphere(light.position, light.distance)` against `this.frustum` (`frustum.intersectsSphere`).
  2. For each visible `SpotLight` with `distance > 0`, compute the tight bounding sphere of its cone `(position, direction, distance, angle)` and test `frustum.intersectsSphere`.
  3. Lights failing the frustum test are disabled before ranking against the `4 / 8 / 16` tier cap. `culledLights` reports frustum rejection. `omittedLights` reports budget rejection.
  4. Rank eligible bounded lights with `castShadow === true` by descending priority, then projected coverage times intensity divided by squared camera distance. Break ties by world and entity. Grant up to the tier's `localShadows` maps. Extra lights in the illumination budget keep contributing direct light.

## Risks / Trade-offs

- **Multi-cascade shadow draw calls on mobile WebGL2** → Cap `low` tier at 1 cascade and `medium` at 2 cascades (1024px), cull casters per cascade frustum using each slice's bounding sphere, and reuse existing `VisibilityRange3D.shadowFar` cutoffs so distant casters skip near cascades.
- **PointLight cubemap shadow cost (6 faces)** → Keep `PointLight` shadows strictly opt-in on `high` tier within the local caster budget; prioritize 1-pass `SpotLight` shadows on `medium` and `high`.
- **Shader variant count on WebGL2** → A lit material upgrades once when it encounters cascades. That program also handles single maps. Cascade count, blend width, matrices and split distances vary through uniforms.

## Migration Plan

1. Add frustum culling for bounded `PointLight` and `SpotLight` volumes in `scene.ts` with unit tests verifying behind-camera lights never evict foreground lights.
2. Add bounded local `SpotLight` / `PointLight` shadow admission in `lights.ts`, `scene.ts` and `measure.ts`.
3. Add versioned `Light3D` cascade controls with migration and docs (`bun run docs`), and implement WebGL2 atlas and WebGPU depth-array lookup with stabilization, caster margin and transition blending.
4. Qualify with grazing/wide-valley shadow pixel checks (sub-texel camera motion, tall behind-near caster, cascade blend, multi-view isolation and local shadow priority) on WebGL2 and WebGPU.
