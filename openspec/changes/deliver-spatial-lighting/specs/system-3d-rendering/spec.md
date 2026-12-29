## MODIFIED Requirements

### Requirement: Bounded local spot and point light shadows

`Light3D.castShadow` SHALL allocate point and spot shadows within each view. Required local lights have first claim on 1, 2 or 4 shared slots by tier. Optional spots start at medium and optional points at high. Within each class use priority, frustum visibility and screen contribution. When the budget is full, admitted optional lights keep their direct contribution. Required lights without coverage are suppressed while shadows are enabled.

#### Scenario: Prioritized interior spotlights under a caster budget

- **WHEN** six optional shadow-casting spotlights illuminate a scene on a quality tier allowing two local shadow casters, with two high-priority spotlights in front of the camera and one higher-intensity spotlight behind the camera
- **THEN** the two visible high-priority spotlights cast aligned shadows into the view, the remaining lights still contribute direct illumination without shadows, and shadow memory metrics charge only the admitted local maps

### Requirement: Frustum-culled local light admission

Before enforcing the per-view local light limit (`4 / 8 / 16` by tier in automatic mode, `4 / 64 / 256` in expanded and direct reference modes), the renderer SHALL cull bounded `PointLight` spheres and `SpotLight` cones against the view frustum so lights outside the camera view cannot evict visible lights from the active light list.

#### Scenario: Off-screen high-intensity lights behind the camera

- **WHEN** twenty bright bounded point lights sit behind the camera while four dimmer bounded point lights illuminate props directly in front of the camera on a quality tier capped at four local lights
- **THEN** all four visible lights illuminate the foreground props and the diagnostic report attributes omitted counts without letting behind-camera lights displace visible ones

## ADDED Requirements

### Requirement: Local lights distributed across a view

A spatial view SHALL support an expanded local lighting budget with conservative per-region light lists. Depth slices SHALL cover orthographic and perspective projection, near-plane crossings and unbounded lights. Only one direct contribution per admitted light may reach a given surface. Light priority, domain, generation and layer membership SHALL decide admission deterministically within the selected budget.

#### Scenario: A street extends beyond the camera

- **WHEN** 96 finite lights along a street and an unbounded light illuminate an expanded high quality view with a nearby spot casting shadows
- **THEN** illuminated samples match the same lights evaluated individually, including points behind the near plane of a light volume and receivers lit by an emitter outside the screen

#### Scenario: A view exceeds a light budget

- **WHEN** lights overlap one screen region, exceed capacity, or are filtered by layer
- **THEN** the view reports the excluded counts and reasons, and an admitted light remains eligible at every point in its range and cone

### Requirement: Local shadow reuse and mandatory occlusion

A finite point or spot light SHALL allow the author to require valid direct visibility. Prioritize this policy over optional detail. Suppress unverified required light and report the reason. Keep ordinary direct-light fallback. Stationary projections SHALL reuse unchanged shadow work and update moving casters, including the area they left. Renderers SHALL invalidate stale work after scene changes, restoration or device replacement.

#### Scenario: The author disables a shadow

- **WHEN** the author disables all shadows in a view or disables shadow reception on a surface
- **THEN** that opt-out uses the admitted light directly, while a zero-strength shadow with mandatory occlusion and no opt-out cannot substitute for a visibility test

#### Scenario: A spot casts an invalid projection

- **WHEN** an authored spot has a half-angle outside the open interval from zero to 90 degrees at the stored precision, or a mandatory emitter has an unbounded range or disabled casting
- **THEN** validation identifies the affected entity and field before the renderer attempts to draw

#### Scenario: Door and character move under a stationary lamp

- **WHEN** a static wall, a hinged door, a moving character and a lamp share a room and the door opens, closes and is removed
- **THEN** the wall can reuse its depth, the moving shadows follow the door and actor, the opened area is lit and coverage agrees with a fresh render

#### Scenario: A camera hides a real occluder

- **WHEN** the camera fades a wall with a keep-shadow policy and later the actual wall is removed and restored
- **THEN** fading preserves the blocked light path, demolition lights the exposed surface, and restoration reinstates the shadow independently of camera position

#### Scenario: The light reaches an actor upstairs

- **WHEN** a light illuminates a character beside it and a closed floor separates another character above it
- **THEN** the first receives direct light on facing surfaces and the second receives no direct light through the floor, including under constrained shadow budgets

### Requirement: Directional diffuse irradiance volumes

A scene SHALL support offline baked, spatially varying diffuse irradiance for movable and static receivers. A sample SHALL respect direction, validity, physical separation by walls or floors and the current placement of its volume. Direct light and existing baked surface illumination SHALL each be counted once. Missing or obsolete samples SHALL have a defined fallback. Invalid baked data SHALL identify the asset and reason.

#### Scenario: A surface reflects colored light

- **WHEN** a colored matte panel faces an illuminated cell and the receiver moves and turns next to a thin separating wall
- **THEN** the facing side gains the expected indirect color, the sealed room rejects samples from beyond the wall, and uncovered positions preserve the surrounding environment

#### Scenario: Replacing a room

- **WHEN** the contributing geometry is removed, reloaded, or replaced by an incompatible bake
- **THEN** old samples are withdrawn before the next affected draw and valid replacement data can be installed without restarting the renderer
