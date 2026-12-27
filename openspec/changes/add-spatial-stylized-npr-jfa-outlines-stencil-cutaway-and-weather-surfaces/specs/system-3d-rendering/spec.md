## ADDED Requirements

### Requirement: Thin exterior shadow for visible characters

An opted-in model or primitive SHALL darken only the immediate exterior of its visible silhouette, within two physical pixels. The effect SHALL respect alpha cutouts, camera clipping and opaque foreground depth. Adjacent marked parts SHALL form a single mask. A view without participants SHALL avoid the extra mask storage and filter work.

#### Scenario: A character aims from cover

- **WHEN** a marked character and weapon overlap in front of the sky and partly behind a solid wall
- **THEN** the visible exterior has a soft dark edge and the interior of the weapon and character stays unchanged
- **AND** the wall and HUD retain their colors and a wholly hidden character contributes no outline

#### Scenario: Marked and unmarked instances

- **WHEN** two instances share an opaque mesh and material but only one requests the shadow
- **THEN** only the marked instance darkens its surroundings and the effect follows its displayed pose

### Requirement: True Depth-Stencil Attachment for Stencil Cutaway and X-Ray Silhouettes

When a view contains any active `Cutaway3D` with `mode: "stencil"` or any occluded `Silhouette3D` entity, `SpatialDevice` MUST allocate a depth-stencil attachment (`DEPTH24_STENCIL8` / `depth24plus-stencil8`) and execute true hardware stencil masking without throwing or falling back to dither.

#### Scenario: Stencil Cutaway3D masks foreground occluders cleanly without throwing

- **WHEN** a camera sets a cutaway focus over a wall tagged with `Cutaway3D.mode: "stencil"` and `fallback: "require"`
- **THEN** the renderer writes the cutaway mask into the hardware stencil buffer and masks the wall crisply across WebGL2 and WebGPU without error

#### Scenario: Occluded character renders an X-ray silhouette without double-drawing visible parts

- **WHEN** a character with `Silhouette3D` stands partially behind an opaque wall
- **THEN** only the depth-occluded portion behind the wall renders the silhouette tint/rim while visible parts render normally with zero self-overlap artifacts

### Requirement: Jump Flood Algorithm Selection Outlines and Depth-Normal Ink Edges

`@takten/graphics3d` MUST provide `Outline3D` (color, pixel width, depth-occlusion style) rendered through a Jump Flood Algorithm (JFA) GPU distance transform for smooth, arbitrarily thick anti-aliased outlines, alongside optional view-level depth-normal edge ink outlines.

#### Scenario: Selected entity renders a crisp 8-pixel outline without corner splits

- **WHEN** a hard-edged box or rigged character attaches `Outline3D` with `widthPixels: 8`
- **THEN** the renderer rasterizes the entity mask, runs `ceil(log2(8))` JFA passes, and composites a smooth antialiased 8-pixel outline with uniform rounded corners and zero split-normal gaps

#### Scenario: Multiple selected entities with distinct colors outline independently

- **WHEN** two overlapping entities carry `Outline3D` with different colors (such as ally blue and enemy red)
- **THEN** the JFA mask preserves per-entity color/ID priority so each silhouette displays its assigned outline color cleanly

### Requirement: Stylized Toon PBR Shading Mode

`Surface3D.kind` MUST support `"toon"` providing stepped or 1D ramp diffuse shading, cool/warm shadow tinting, crisp stylized specular bands (including optional Kajiya-Kay anisotropic hair highlight), and Fresnel rim illumination while remaining compatible with Takten shadows, decals, and post-processing.

#### Scenario: Toon character receives CSM shadows and stepped ramp lighting cleanly

- **WHEN** a character uses `Surface3D.kind: "toon"` with a 3-band shading ramp and directional shadow reception
- **THEN** lit, midtone, and shadowed regions map crisply to the ramp bands and shift toward `shadowTint` without breaking HDR tone mapping or Bloom

### Requirement: Global Dynamic Surface Weather Modulation

`@takten/graphics3d` MUST provide `WeatherSurface3D` enabling view-level dynamic wetness (porosity-aware albedo darkening, roughness flattening, animated upward-facing raindrop ripples) and world-up/occlusion-masked snow or dust accumulation across lit opaque surfaces.

#### Scenario: Increasing wetness darkens porous stone and increases specular sheen

- **WHEN** `WeatherSurface3D.wetness` ramps from `0.0` to `1.0` on a porous stone floor and a metallic pillar
- **THEN** porous stone (`metalness == 0`) darkens albedo proportionally to porosity while dropping roughness to reflect sky/SSR highlights, whereas metallic surfaces keep accurate metal reflectance without dark over-absorption

#### Scenario: Snow accumulates on upward-facing exposed surfaces while avoiding sheltered undersides

- **WHEN** `WeatherSurface3D.snow` increases above `0.0`
- **THEN** upward-facing roofs and ground slopes blend smoothly toward snow albedo and roughness while vertical walls and undersides remain clear
