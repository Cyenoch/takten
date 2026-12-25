# Tasks

## 1. Frustum-culled local light admission and local shadows

- [ ] 1.1 Add sphere-frustum (`PointLight`) and cone-bounding-sphere-frustum (`SpotLight`) culling in `packages/backends/render-pixi/src/three/scene.ts` before ranking local lights against the quality-tier cap (`4 / 8 / 16`). Verify with unit tests confirming off-screen bright lights behind the camera never evict visible foreground lights (“Off-screen high-intensity lights behind the camera”).
- [ ] 1.2 Add per-tier local shadow caster budgets in `packages/render/src/quality.ts`, enable bounded `SpotLight` (and opt-in `PointLight` on `high`) shadow casting in `three/lights.ts` and `three/scene.ts`, and include admitted local shadow maps in `three/measure.ts`. Verify with priority/budget unit tests and a multi-spotlight pixel check (“Prioritized interior spotlights under a caster budget”).

## 2. Practical-split Cascaded Shadow Maps (CSM)

- [ ] 2.1 Add versioned cascade controls (`shadowCascades`, `shadowSplitLambda`, `shadowCascadeBlend`, `shadowCasterMargin`) to `Light3D` in `@takten/graphics3d` with schema migration and authoring hints, regenerate docs via `bun run docs`, and verify authoring and command preset tests pass.
- [ ] 2.2 Implement Practical Split Scheme cascade computation, bounding-sphere world-texel snapping, pancake near-plane caster margin, texel-scaled normal-offset bias and smooth split blending in `three/lights.ts` and `three/scene.ts`, using isolated per-material WebGL2 injection (zero global `ShaderChunk` mutation) and WebGPU `CSMShadowNode` / depth-array lookup parity alongside `Atmosphere` shadow distance fade and `@spatial pbr` surfaces (“Wide sunlit valley from feet to horizon”, “Two views with different cascade counts and atmosphere fade”).

## 3. End-to-end qualification

- [ ] 3.1 Run `bun run check`, `bun run test`, WebGL2 and WebGPU shadow comparison pixel checks (covering sub-texel camera panning, tall behind-near casters, cascade border blend, multi-view isolation and device restore), and `openspec validate --all --strict --no-interactive`.

## Workflow follow-up

- Archive the change with `openspec archive add-cascaded-and-local-spatial-shadows` after implementation and review pass all gates.
