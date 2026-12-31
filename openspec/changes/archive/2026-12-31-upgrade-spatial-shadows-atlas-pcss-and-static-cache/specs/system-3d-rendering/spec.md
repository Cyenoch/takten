## ADDED Requirements

### Requirement: Single 2D Shadow Atlas Packing Within Sampler Limits

The 3D renderer MUST pack all active directional shadow cascades, `SpotLight` shadows, and `PointLight` shadow faces for a view into a single 2D depth atlas allocated by a deterministic quadtree allocator with per-tile guard bands, consuming exactly one depth texture sampler in fragment shaders.

#### Scenario: Four cascades plus four local shadow lights bind one shadow sampler

- **WHEN** a view renders 4 directional shadow cascades and 4 local shadow-casting spot lights on a WebGL2 device with `MAX_TEXTURE_IMAGE_UNITS == 16`
- **THEN** all 8 shadow projections reside in disjoint tiles of a single 2D depth atlas and PBR materials bind only one shadow atlas sampler without exceeding hardware texture unit limits

#### Scenario: Atlas capacity overflow degrades deterministically by priority and distance

- **WHEN** requested shadow tiles exceed the active quality tier's shadow atlas resolution
- **THEN** the allocator steps down lower-priority distant local light tile sizes or omits excess shadow tiles deterministically and records exact atlas utilization in render diagnostics

### Requirement: Static and Dynamic Shadow Tile Caching

The shadow renderer MUST support separating static shadow casters from dynamic casters so stationary lights and unchanged static tiles reuse a cached static depth atlas via GPU depth copy and re-rasterize only dynamic casters each frame.

#### Scenario: Stationary spot light skips static geometry rasterization across idle frames

- **WHEN** a stationary shadow-casting `SpotLight` illuminates static walls and one moving character
- **THEN** static walls render into the cached static atlas tile once and subsequent frames copy that static depth tile and rasterize only the moving character

#### Scenario: Moving light or mutated static caster invalidates only affected tiles

- **WHEN** a static caster moves, toggles visibility, or a light transform changes
- **THEN** only atlas tiles whose frustum intersects the changed entity or light are marked dirty and re-baked without invalidating unrelated cached tiles

### Requirement: Contact-Hardening PCSS Soft Shadows

On `high` quality tier, `Light3D` MUST support opt-in Percentage-Closer Soft Shadows (PCSS) parameterized by physical light angular radius / source size so shadow edges stay sharp near contact points and soften smoothly with blocker-to-receiver distance.

#### Scenario: Shadow edge sharpens near caster base and widens toward tip

- **WHEN** a tall pole casts a PCSS directional shadow across a ground plane
- **THEN** the shadow penumbra width increases monotonically with distance from the pole base while remaining crisp where the pole meets the ground

#### Scenario: Low and medium tiers fall back to single-pass Vogel PCF

- **WHEN** a light enables PCSS on `low` or `medium` quality tiers
- **THEN** the renderer degrades cleanly to fixed-radius IGN-rotated Vogel PCF without executing the blocker-search pass
