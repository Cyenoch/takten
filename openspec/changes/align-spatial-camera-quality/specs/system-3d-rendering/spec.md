## ADDED Requirements

### Requirement: Camera depth of field at the displayed pose

A perspective camera SHALL offer opt-in depth of field driven by forward focus distance in metres, f-number, vertical sensor height in millimetres, vertical field of view and maximum blur radius in physical pixels. Each admitted view SHALL use its own opaque depth and clip planes. Near and far defocus SHALL remain separate in linear light. Changing optics SHALL preserve the simulation, displayed projection and pointing coordinates.

#### Scenario: Rack focus past an opaque silhouette

- **WHEN** a near object in focus occludes a brighter distant pattern, then the camera focuses on the pattern
- **THEN** the distant pattern softens without tinting the focused foreground and becomes sharp on the next focus sample while the near silhouette spreads over the background
- **AND** the blur stays within the requested radius under standard and reversed depth, even at viewport edges

#### Scenario: Independent oblique and orthographic shots

- **WHEN** a perspective shot cuts, a second view is orthographic and a texture camera holds the previous frame
- **THEN** the new shot uses only its current color and depth, the orthographic view reports the skipped lens and the held output is unchanged
- **AND** disabling the lens, setting its radius to zero or dropping below its minimum tier removes its work and releases dedicated attachments

#### Scenario: Invalid physical lens

- **WHEN** an enabled lens has a nonpositive aperture or sensor height or a focus distance at or below the lens focal length
- **THEN** the renderer identifies the camera and lens field before submitting the affected work

### Requirement: Project decals and inspect surface work across spatial backends

WebGL2, WebGPU and native SHALL project Decal3D in the opaque or masked receiver draw after coverage and weather response and before lighting. Visibility, receiver layers, order, pose, box depth, facing, tint, opacity, alpha cutoff and depth coverage SHALL govern projection. Lit receivers SHALL use requested normals or explicitly permitted color-only fallback. Material and particle diagnostics SHALL report submitted work and omissions per refreshed view.

#### Scenario: Move an ordered mark across a layered scene

- **WHEN** a camera moves past a marked upright wall, a sloped floor, a masked opening, an occluder, an excluded layer and a particle stream, then the marks move, hide and return
- **THEN** the three backends agree within declared image tolerances at matching camera poses, simulation steps, tiers, dimensions and exposures, with no projection through the mask, onto the excluded surface or outside the box
- **AND** the normal changes the lit sample, changing the particle budget changes only admitted work and its reported cause, and projection does not alter shadow coverage

#### Scenario: A projected normal needs an extra binding

- **WHEN** a required normal is missing or the binding budget cannot fit the mandatory inputs
- **THEN** the failed projection identifies the projector and the missing input or limit
- **AND** a color-only fallback is reported when explicitly permitted

#### Scenario: Reuse and replace decal sources

- **WHEN** repeated marks share a texture and a normal map, one source is replaced, the last mark expires and the view is released
- **THEN** the next refreshed view uses the replacement, the material programs stay warm across pose and range changes, and unused projection resources retire with their final consumers
