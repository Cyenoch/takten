# Spec Delta

## ADDED Requirements

### Requirement: Cascaded directional shadows with stabilization and blending

Shadow-casting directional lights SHALL support quality-tiered Cascaded Shadow Maps (1 to 4 practical-split cascades) with per-cascade world-texel snapping, near-plane caster margin extrusion, per-cascade texel-scaled normal-offset bias, smooth cascade-border transition blending and distance shadow fade across WebGL2 and WebGPU.

#### Scenario: Wide sunlit valley from feet to horizon

- **WHEN** a perspective camera pans and orbits across a 120-metre terrain with near foreground props, tall occluders behind the camera's near cascade slice, and distant structures under a high-quality directional shadow light
- **THEN** close shadows retain sharp texel density without sub-pixel edge crawling during sub-texel camera motion, tall casters outside the camera's near slice still cast complete shadows, cascade transitions blend without hard seam lines, and shadows fade smoothly at the configured shadow reach

### Requirement: Bounded local spot and point light shadows

`Light3D.castShadow` SHALL be supported for `SpotLight` (and opt-in `PointLight` on high quality) under a quality-tiered active caster budget prioritized by `Light3D.priority`, frustum visibility and screen-space contribution. Exceeding the active caster cap SHALL disable shadows on lower-priority lights without dropping their direct illumination or corrupting other views.

#### Scenario: Prioritized interior spotlights under a caster budget

- **WHEN** six shadow-casting spotlights illuminate a scene on a quality tier allowing two local shadow casters, with two high-priority spotlights in front of the camera and one higher-intensity spotlight behind the camera
- **THEN** the two visible high-priority spotlights cast aligned shadows into the view, the remaining lights still contribute direct illumination without shadows, and shadow memory metrics charge only the admitted local maps

### Requirement: Frustum-culled local light admission

Before enforcing the per-view local light limit (`4 / 8 / 16` by quality tier), the renderer SHALL cull bounded `PointLight` spheres and `SpotLight` cones against the view frustum so lights outside the camera view cannot evict visible lights from the active light list.

#### Scenario: Off-screen high-intensity lights behind the camera

- **WHEN** twenty bright bounded point lights sit behind the camera while four dimmer bounded point lights illuminate props directly in front of the camera on a quality tier capped at four local lights
- **THEN** all four visible lights illuminate the foreground props and the diagnostic report attributes omitted counts without letting behind-camera lights displace visible ones
