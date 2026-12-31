# Why

> `deliver-spatial-lighting` owns the stationary local shadow cache. Scope further work here to the atlas, directional cache, receiver bias and PCSS.

While Cascaded Shadow Maps and local spot/point shadow budgets (`add-cascaded-and-local-spatial-shadows`) establish multi-light shadow coverage, four production bottlenecks remain that break mobile compatibility, waste shadow draw calls, and cap shadow realism:

1. **Mobile WebGL2 16-texture-unit ceiling**: Mobile WebGL2 GPUs commonly expose `MAX_TEXTURE_IMAGE_UNITS = 16`. Binding 4 separate directional cascade textures, 4 local spot shadow textures, 1–2 point shadow maps, PBR material maps, IBL, and decals simultaneously exceeds 16 fragment samplers and causes draw failures or silent drops.
2. **Redundant static shadow re-rendering every frame**: Static terrain, walls, and buildings are re-rendered into every cascade and stationary local shadow map on every frame even when neither the light nor static geometry moved, burning 60%–80% of shadow pass cost needlessly.
3. **Slope-dependent acne vs Peter Panning trade-off**: Fixed constant and normal biases either leak light under thin walls or stripe steep grazing receivers because they ignore the actual light-space depth gradient of the receiving triangle.
4. **Uniform-blur PCF penumbras**: Fixed-radius Vogel PCF produces identical blur width right at a contact point and ten meters away from the caster, lacking physically grounded contact-hardening soft shadows.

# What Changes

- **Single 2D Virtual Shadow Atlas**: Pack all directional cascades, `SpotLight` shadows, and `PointLight` 6-face projections into a single 2D depth atlas (`2048^2` on `medium`, `4096^2` on `high`) managed by a deterministic quadtree tile allocator with explicit guard bands, consuming exactly **one** fragment comparison sampler (`sampler2DShadow`) regardless of active shadow count.
- **Static / Dynamic Shadow Tile Cache**: Separate static casters from dynamic casters for stationary lights and stable directional cascades: render static casters into a cached static depth atlas only when light transforms or static caster sets change, then composite dynamic actors on top via GPU depth-blit + incremental dynamic rasterization.
- **Receiver-Plane Depth Bias**: Compute per-fragment light-space receiver-plane depth derivatives (`dZ/dU`, `dZ/dV`) via screen-space partial derivatives (`dFdx`/`dFdy`) in `highp` to eliminate grazing-slope shadow acne without increasing Peter Panning.
- **Contact-Hardening PCSS Soft Shadows**: Add opt-in Percentage-Closer Soft Shadows (PCSS) on `high` tier using IGN-rotated Vogel-disk blocker search, similar-triangle penumbra estimation from `Light3D.shadowRadius` / angular diameter, and variable-radius Vogel PCF clamped strictly inside each atlas tile's guard band.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Pack directional cascades and local shadows into a single 2D shadow atlas with static/dynamic tile caching and opt-in contact-hardening PCSS.
- `system-rendering-shaders` — Specify single-sampler 2D shadow atlas sampling with guard-band clamping, `highp` receiver-plane depth bias, and IGN-rotated Vogel PCSS across WebGL2 and WebGPU.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/core/render`, `packages/backends/render-pixi`.
- **Dependencies**: Zero new dependencies. Extends `add-cascaded-and-local-spatial-shadows` cleanly; replaces per-light shadow sampler proliferation with a single atlas binding.
- **Determinism**: Strictly presentation shadow rendering; deterministic quadtree tile allocation order and IGN seedless screen-space rotation preserve identical frames across runs.

# Non-Goals

- Hardware ray-traced shadows or virtual page streaming exceeding single-atlas VRAM budgets.
- Colored semi-transparent caustic shadow maps (covered for water in `add-spatial-water-planar-reflections-caustics-and-ripples`).
