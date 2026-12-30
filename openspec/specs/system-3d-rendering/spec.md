# 3D Rendering

## Purpose

Let games draw, animate and select lit 3D objects through Takten components and rendering services alongside 2D content.

## Requirements

### Requirement: Spatial drawables from ECS data

A game SHALL be able to create a box, plane, sphere, cylinder, camera-facing textured quad or selected model scene with ordinary component data and asset handles. Each drawable SHALL use its displayed spatial transform, visibility and layer in every eligible view. Game code supplies neither renderer objects nor a second frame loop.

#### Scenario: A playable mixed scene

- **WHEN** a game spawns a model on a cylinder with a billboard above it, rotates the parent, and draws two cameras and a screen HUD
- **THEN** both cameras see the same pose from their respective angles, each billboard faces its own camera and the HUD appears once

#### Scenario: Reused identities

- **WHEN** both Worlds contain the same numeric entity ID, one drawable disappears and its slot is reused for a different kind
- **THEN** only the removed instance disappears and the replacement inherits none of its appearance, animation or selection state

### Requirement: Surface and lighting controls

Authors SHALL have unlit and metallic-roughness surfaces, base color and texture, masked and blended alpha, normal and emissive maps, clearcoat, ambient, directional, point and spot lights, image-based lighting and directional shadows. Cameras SHALL select environment, exposure and tone mapping. Layer and quality control lighting and shadows per view. A sparse instance override SHALL affect only selected fields and slots, inheriting all other source data.

#### Scenario: Repeated model under moving lights

- **WHEN** two instances share a model, an author overrides one material slot and moves a light across them
- **THEN** only the selected instance changes material, lit faces respond to the light and an unlit reference retains its color

#### Scenario: Shadow budget and layer isolation

- **WHEN** a caster and receiver share a view with a shadow-casting light and a second view excludes the light
- **THEN** the first view shows the caster's shadow, the second receives neither its light nor its shadow and disabling shadows removes shadow work from both

#### Scenario: Environment and view exposure

- **WHEN** cameras with different exposures show a glossy coated object beside a matte object and the environment changes
- **THEN** highlights and reflections follow the new environment and each camera's exposure, while the HUD and unrelated cameras keep their own appearance

#### Scenario: Highlight one textured actor

- **WHEN** a game tints one glTF instance and fades another with an explicitly blended slot, then changes the first override
- **THEN** only selected fields change, textures, UVs, skinning, normals and emission survive and an unknown slot reports the actor and field

#### Scenario: Light a procedural surface

- **WHEN** a light moves across a textured surface with emission off and UVs repeated on one axis and mirrored on the other
- **THEN** the shadow darkens the patterned ground, the atlas matches an isolated image at mip boundaries and another instance retains its own sampler

### Requirement: Repeated rigid geometry

A game SHALL be able to reuse rigid geometry across many entities and camera views. Rendering compatible copies together SHALL preserve transforms, visibility, material choices, shadow participation and live selection identity. Performance reports SHALL distinguish submitted draws from the instances they contain.

#### Scenario: Edit and remove a repeated prop

- **WHEN** a level displays hundreds of identical props, moves one across the view edge, overrides another's material and removes a third
- **THEN** compatible copies use fewer submissions than separate draws, each change affects only its subject and selection still identifies the correct live entity after slot reuse

#### Scenario: Different ordering requirements

- **WHEN** repeated objects include opaque, masked, reflected and overlapping blended copies
- **THEN** faces, coverage, shadows and transparency agree with an individually drawn reference from each camera

### Requirement: Independent model poses

Each model instance SHALL support absolute sampling of a named clip including node transforms, skinning and morph weights. It SHALL support looping, clamping, speed changes, a held pose and a blend between two independently sampled clips at a normalized weight. Switching or clearing a clip SHALL reset channels absent from the new pose to their authored values.

#### Scenario: One source at two playheads

- **WHEN** one instance loops across the clip end and a second instance holds at its midpoint
- **THEN** their poses match independent samples of the source, including a joint and a morph target, in every view

#### Scenario: Clip with fewer channels

- **WHEN** playback switches from a clip animating the arm and face to one animating only the arm
- **THEN** the face returns to its authored pose even after repeated seeks and the arm follows the new clip

#### Scenario: Seek through a blend

- **WHEN** a model blends a walk and a run with different clip times, then the author scrubs away and back to the same sample and weight
- **THEN** joints and morphs reproduce the same pose, weights zero and one reproduce the respective single clips and channels absent from both use their authored values

### Requirement: Pick the displayed surface

An explicit pick in a 3D view SHALL resolve the displayed frame and its World and live entity or a miss at the chosen pixel center. A named texture view SHALL use its last published picture, including while updates are held. It SHALL respect view clipping, depth, deformation, billboards, instances and alpha coverage before image post-processing. A stale or unavailable frame SHALL produce a distinct result. Frames without pick requests SHALL incur no selection pass or readback.

#### Scenario: Alpha and animation change the hit

- **WHEN** a sample falls in a masked hole, on an animated limb outside its bind pose, or on a fully transparent part of a billboard
- **THEN** the hole and zero-alpha samples expose the object behind them and the moving limb selects the animated entity

#### Scenario: Blended surfaces overlap

- **WHEN** two blended fragments with positive coverage draw over an opaque surface at the sample
- **THEN** the last contributing fragment that passed the depth test wins in the displayed draw order

#### Scenario: Held target versus live camera

- **WHEN** the subject moves while its portrait is held and a pick targets the portrait's previous position
- **THEN** the portrait identifies the subject at the held pose while a simultaneous live view uses its current pose

#### Scenario: Asynchronous result arrives after replacement

- **WHEN** a pending hit completes after a view, device, scene or entity generation was replaced
- **THEN** the result reports a stale frame and cannot select the replacement

### Requirement: Display of controller-driven skeletal poses

A rendered model SHALL apply its selected animation pose, including joint and morph channels and attached items, to the correct instance at the display sample. Views, shadow passes and displayed-frame picking SHALL agree at that sample. A delayed visual asset SHALL join the current action. Pose evaluation SHALL preserve independent playback of other instances and direct model clips.

#### Scenario: Camera and portrait

- **WHEN** a running character swings a weapon outside its rest bounds, one camera refreshes and a portrait holds its previous frame
- **THEN** the live image, shadow and pick reflect the new arm and weapon, the held image and pick retain their prior pose and the next portrait refresh matches the new sample

#### Scenario: Late load and restore

- **WHEN** two actors share a mesh, one model becomes ready during a crossfade and the game later restores an earlier step
- **THEN** each actor shows its own phase, the late model joins without restarting and stale interpolation or attachments cannot leak across restoration

### Requirement: Skeletal rendering cost and lifetime

Render audits SHALL distinguish shared geometry and textures, per-instance skeleton data, active pose work, palette uploads, draws and submitted triangles. Compatible static geometry SHALL retain its batching behavior. The backend SHALL release detached instance resources and retain shared data through its last consumer.

#### Scenario: A crowd shares one skeleton source

- **WHEN** a scene shows independently posed copies under two cameras, removes half the actors and closes the final view
- **THEN** immutable geometry is charged once per source generation, per-instance mutable state is counted separately, repeated views reuse a common pose sample and final disposal releases the remaining owned allocations

### Requirement: Spatial effect layers

A spatial composition SHALL place rigid mesh copies, textured planes and camera-facing quads in world space. Authors SHALL be able to animate position, rotation and size of rigid surfaces, their tint, blended opacity and masked reveal threshold. Each camera SHALL see one common time sample with its own orientation, visibility, depth and transparency ordering.

#### Scenario: A bloom from opposite sides

- **WHEN** opposite cameras observe two staggered rings of opening petals, a ground plane, a billboard and an opaque prop, then exchange view order
- **THEN** the petal poses agree in world space, each billboard faces its camera, the prop occludes the correct parts and translucent overlaps match individually drawn references for each camera

#### Scenario: Independent surface animation

- **WHEN** two plays share a model and texture, one changes the reveal threshold of a masked petal and fades a blended plane
- **THEN** coverage and opacity change on the intended surfaces only, both plays retain their poses and the shared source keeps its authored values

### Requirement: Spatial effect resources and limits

Spatial playback SHALL bound the number of live drawables and submitted geometry under the selected quality policy. It SHALL share immutable sources, retire per-play state on cancellation or expiry and recover the current sample after device replacement.

#### Scenario: Limit copies and restore the display

- **WHEN** a quality limit reduces decorative geometry, one of two plays ends and the device is restored during the survivor's unfolding motion
- **THEN** the cost report names the affected layer and limit, the surviving effect resumes at its current age with valid textures and closing the last play releases its owned resources

### Requirement: Emission from posed surfaces

Spatial effects SHALL sample points and directions on a selected model surface by area, an optional weight mask, or a stable surface location. Rigid, skinned and morphed sources SHALL use the selected actor's pose at the sample time. A birth SHALL declare whether it follows later deformation or moves freely. Views SHALL share the same motion sample.

#### Scenario: Shed sparks from an animated blade

- **WHEN** two instances of one mesh play different takes, a weighted section of one emits sparks and a second camera opens
- **THEN** new sparks originate on the selected deformed section with its surface normal, zero-weight faces emit none and detached sparks keep their world trajectories in both views

#### Scenario: Replace a surface

- **WHEN** an author selects a zero-area region or replaces a mesh with one lacking the referenced slot
- **THEN** the affected binding is identified before sampling and no particle attaches to an unrelated face or replacement instance

### Requirement: Spatial particle rendering

An emitter SHALL support oriented and camera-facing quads, lit and unlit mesh instances, continuous textured ribbons, beams with movable endpoints and branches, and bounded light output. Renderers SHALL share particle attributes while preserving per-view clipping, depth, transparency order and material overrides. Bounds SHALL include displaced vertices, long segments and detached tails.

#### Scenario: Orbit a swarm

- **WHEN** opposite cameras view overlapping mesh shards, billboards and moving lights through a partly occluding arch
- **THEN** opaque depth agrees with the reference, each camera sees the correct transparent order and billboard orientation, compatible opaque shards batch and changing view order preserves both pictures

#### Scenario: Inspect a ribbon and a branched beam

- **WHEN** a trail crosses the view with both endpoints offscreen, its source pauses and teleports, and a beam target moves then disappears
- **THEN** the crossing segment remains visible, repeated positions produce finite geometry, the teleport breaks the strip, texture distance is continuous on each segment and only the lost beam branch retires

### Requirement: Volumetric presentation

A spatial camera SHALL integrate a bounded volume from the correct entry point to its exit or nearer solid depth in that view. Emission, extinction, light response and sample density SHALL be controllable. A held view SHALL preserve its published picture until refreshed. A planar alternative SHALL declare its viewing limits.

#### Scenario: Pass through smoke

- **WHEN** a camera moves from outside to inside a plume with a wall cutting through it and a second view holds its earlier picture
- **THEN** the plume remains finite on both sides of the boundary, the wall obscures the portion behind it, the held image stays fixed and the next refresh uses the current field with its own camera

### Requirement: Playable spatial effects example

A new standalone 3D example SHALL expose six repeatable effects in one playable encounter through normal game, editor and build entry points. It SHALL support pointer, touch and keyboard interaction, camera orbit, action replay and reset. Authored effects SHALL respond to live world-space inputs, motion and occlusion. A recorded run SHALL reproduce the encounter through the same input path.

#### Scenario: Strike the glass shield

- **WHEN** a player strikes the moving guardian on the left and then above while orbiting the camera
- **THEN** each ripple starts at its own contact, travels around the curved shell and visibly overlaps the other, trailing light clears to the resting rim and the interior remains visible through the glass

#### Scenario: Inspect the layers of one strike

- **WHEN** the player repeats one fixed strike against a patterned background with each material contribution isolated and then combined
- **THEN** the resting outline, bending glass, moving caustics and trailing light remain distinguishable at the same times, the wave advances across the sphere and the background returns to its resting appearance after the tail

#### Scenario: Dodge the vortex and swing the blade

- **WHEN** the guardian creates a fire vortex and the player crosses its path, dodges and swings the equipped blade
- **THEN** a rising spiral sheds hot particles that cool to smoke, the danger area agrees with the encounter rules and the blade leaves a fading strip attached to its moving edge through the swing

#### Scenario: Chain lightning and open a gravity well

- **WHEN** the player links moving pylons, disables one and opens a gravity well near loose fragments
- **THEN** arcs track the surviving targets, released fragments turn inward, the backdrop bends near the well and the crosshair and HUD remain legible

#### Scenario: Break the guardian and restart

- **WHEN** the final strike breaks the shield and defeats the guardian during active effects, then the player restarts
- **THEN** fragments leave the posed model, a shock front precedes the fading plume, defeat occurs once, restart clears every old tail and the next encounter accepts a fresh strike

#### Scenario: Repeat a single action on another target

- **WHEN** a player selects any of the six actions independently and runs the same recorded command from the same setup on another supported profile
- **THEN** the example restores the required actors, executes the action through its normal rules, reproduces gameplay outcomes and identifies the selected live or baked visual layers

### Requirement: Cascaded directional shadows with stabilization and blending

Shadow-casting directional lights SHALL support quality-tiered Cascaded Shadow Maps (1 to 4 practical-split cascades) with per-cascade world-texel snapping, near-plane caster margin extrusion, per-cascade texel-scaled normal-offset bias, smooth cascade-border transition blending and distance shadow fade across WebGL2 and WebGPU.

#### Scenario: Wide sunlit valley from feet to horizon

- **WHEN** a perspective camera pans and orbits across a 120-metre terrain with near foreground props, tall occluders behind the camera's near cascade slice, and distant structures under a high-quality directional shadow light
- **THEN** close shadows retain sharp texel density without sub-pixel edge crawling during sub-texel camera motion, tall casters outside the camera's near slice still cast complete shadows, cascade transitions blend without hard seam lines, and shadows fade smoothly at the configured shadow reach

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

### Requirement: Single-pass opaque rendering with demand-driven snapshot copy

When a spatial view contains translucent shaders, soft intersections or volumetrics that read opaque color or depth, the renderer SHALL draw opaque, masked and hashed geometry once into the primary linear target and populate the opaque snapshot via a GPU copy or resolve before drawing translucent consumers, incurring zero duplicate opaque shading passes.

#### Scenario: Opaque scene with soft particles and refraction lenses

- **WHEN** a 3D view containing 100 opaque props, ten overlapping refraction lenses and a depth-fading plume renders on WebGL2 and WebGPU
- **THEN** draw-call diagnostics record exactly one opaque pass per frame (matching an effect-free baseline for opaque draws), all lenses and plumes read the completed opaque color and depth, and output pixels match the reference within tolerance

#### Scenario: Transparent casters and foreground occlusion under MSAA

- **WHEN** a shadow-casting mesh has masked, hashed and transparent slots, ordinary glass precedes a refracting surface, and opaque geometry covers part of that surface
- **THEN** each eligible slot draws once per required shadow map and main color pass, the refracted color includes the masked and hashed slots and excludes the glass, and the foreground keeps its original depth coverage

#### Scenario: Per-view snapshot demand and screenshot reuse

- **WHEN** consumers request only color, only depth or both, and a viewport with helpers is captured twice at the same displayed step
- **THEN** the renderer transfers only requested inputs on the GPU, shares one budget charge between the view's consumers, refreshes helper-free inputs for the first screenshot and reuses them for the second
- **AND** a view with no eligible readers releases its snapshot and spends no capture budget

### Requirement: Cross-backend atmosphere and decal normal parity

WebGPU spatial views SHALL execute the same analytical exponential height fog, distance start, additive attenuation, horizon blending with the visible panorama or view clear color and directional shadow distance fade as WebGL2. Managed unlit programs SHALL retain ownership of their final color. Projected `Decal3D` normal maps SHALL perturb receiver normals on both WebGL2 and WebGPU without dropping normals or throwing missing-support errors on lit receivers.

#### Scenario: Height fog, horizon blend and normal-mapped decals across backends

- **WHEN** the same 3D valley scene with combined height-and-distance fog, a rotated equirectangular sky, shadow distance fade, an additive beam and a normal-mapped ground decal renders on WebGL2 and WebGPU
- **THEN** both captures match within declared pixel tolerances for fog density, horizon sky transition, additive attenuation, shadow fade and lit decal surface normals

### Requirement: Zero-recompile dynamic decal range updates

Spawning, moving or expiring projected `Decal3D` instances on a receiver SHALL update uniform range parameters without cloning receiver materials or triggering GLSL/WGSL shader recompilation once the receiver's active texture-slot layout is cached.

#### Scenario: Spawning and expiring footprints on terrain

- **WHEN** twenty sequential decals spawn and expire across a lit terrain receiver over sixty frames
- **THEN** shader compilation and material clone counters remain flat after the initial texture-slot layout warms up, and every active decal renders in authored order

### Requirement: Capability-gated reversed-Z depth precision

The spatial renderer SHALL enable reversed-Z depth (`near -> 1`, `far -> 0`, `GreaterEqualDepth`) on WebGPU and on WebGL2 devices supporting `EXT_clip_control` and 32-bit float depth attachments, while retaining standard depth transparently on unextended WebGL2 devices without changing visible scene geometry or depth-based effects.

#### Scenario: Distant coplanar surfaces and depth reconstruction across depth modes

- **WHEN** a perspective camera with `near = 0.1` and `far = 2000` views distant closely spaced roof and road surfaces, decals, cutaways and depth-fading plumes on a reversed-Z host and a standard-depth WebGL2 host
- **THEN** the reversed-Z host displays the nearer of two overlapping surfaces 1 cm apart at 1500 m in either submission order and picks that same surface
- **AND** both conventions reconstruct decal coverage, focus cutaways and depth gaps within the precision of their respective attachments

#### Scenario: First frame, held views and device replacement

- **WHEN** perspective and orthographic cameras render on low and high quality, a texture view holds its image, and the active graphics context is lost and restored
- **THEN** projection, culling, transparent ordering, directional shadow cascades and one-pixel picking use the active depth convention from the first frame, including after shader preparation or graphics recovery
- **AND** picks use the held projection until refresh, lost pictures expire, and a restored WebGL2 context without clip control or float depth renders with standard depth
- **AND** alternating spatial views and planar UI restores WebGL's default clip range and depth clear value for planar work

### Requirement: Reuse lighting pipelines when moving between local lights

For a fixed view, material, pass, shadow configuration and device, WebGPU SHALL reuse warmed lighting pipelines as the identities and counts of ordinary unshadowed point and spot lights change within the view budget, once each participating light type has rendered. Each view SHALL receive the contribution of its currently admitted lights. A local light budget SHALL apply only to local lights.

#### Scenario: Cross a lit area and return

- **WHEN** a receiver first renders under a point and a spot light, then under another point, a full set of local lights, zero lights and the original pair
- **THEN** the pixels follow the active lights, the dark view carries no residual light and the changes after the first frame create zero additional WebGPU render pipelines

#### Scenario: Mix local lighting with sky and sun lights

- **WHEN** a scene also uses more than four hemisphere lights or eight directional lights
- **THEN** the contribution of each visible hemisphere and directional light is preserved independently of the local light budget

#### Scenario: Resume cascaded shadows

- **WHEN** the camera temporarily disables a directional light's cascaded shadows and returns to the same shadow and material configuration
- **THEN** the depth maps can be released while disabled and the restored surface uses the original shading program with current shadow data

### Requirement: Local sky visibility on lit surfaces

A transformed `Interior3D` SHALL retain a fraction `skyVisibility` in [0, 1] of linear ambient, hemisphere and environment illumination at each lit fragment, including diffuse, specular and clearcoat response. The default of 1 SHALL preserve the outdoor result. Direct lights, emission, unlit color, coverage, depth and exposure SHALL remain independent of the fraction.

#### Scenario: Looking through a doorway

- **WHEN** a camera outside a rotated room sees one floor continuing into the room, a glossy prop and a moving character
- **THEN** the covered portions receive the room's indirect light, the uncovered portions receive outdoor light, and the transition follows the displayed surfaces even for batched copies without room membership

#### Scenario: Interior fixtures

- **WHEN** the retained fraction drops to zero in a room containing a point light, a spotlight, directly sunlit geometry and a glowing unlit sign
- **THEN** the direct light, its shadows, the sign and the emitted radiance retain their contributions while external reflections disappear

### Requirement: Exterior openings and bounded room selection

Each exterior `Opening3D` SHALL admit sky at its rectangle with smooth falloff to the room value over `skyReach` metres (default 2.5). A reach of zero or a destination room SHALL admit no exterior light. Overlapping openings SHALL use the strongest transmission in their room and overlapping rooms SHALL use the lowest resulting visibility. Each view SHALL have a finite, quality-dependent budget for nearby rooms and openings.

#### Scenario: A window above a sill

- **WHEN** a lit surface passes an open window, a solid wall and a passage to a second room
- **THEN** the brightest transition follows the window, fades with distance in metres and disappears when the window's reach becomes zero

#### Scenario: Independent views after preparation and recovery

- **WHEN** two cameras face different groups among hundreds of rooms, exchange order, lower quality, then recover the rendering device
- **THEN** each view uses its own nearby rooms within the active budget, the first restored frame reflects current poses and settings, and sky visibility introduces zero depth or fullscreen passes

#### Scenario: Walking towards a doorway in a crowded perspective view

- **GIVEN** a stationary lit surface visible through an exterior opening and more rooms or openings than the current tier can admit
- **WHEN** a camera translation exchanges the last two candidates or a turn brings another room across a frustum edge
- **THEN** the surface's sky response SHALL transition continuously through the corresponding budget boundary
- **AND** a camera inside a single room SHALL retain its authored sky visibility and eligible nearby openings, independently of the previous view

#### Scenario: Panoramic sky and atmospheric fog

- **WHEN** two perspective views use panorama backgrounds, height fog and the same environment texture for reflections
- **THEN** each background keeps its own intensity while local sky visibility affects the diffuse, metallic and clearcoat surfaces in that view

#### Scenario: Entering from beyond the view

- **WHEN** a view prepares a visible receiver with a room outside the frustum and the receiver then travels into and out of the room
- **THEN** its existing lit program handles the room changes, including a fully open room, with no pipeline compilation on crossing

#### Scenario: Preparing the first interior after a frame is displayed

- **WHEN** a view has already drawn a lit surface and a subsequent scene preparation includes the first interior
- **THEN** picking continues to use the displayed view until publication and the next draw uses the prepared lighting pipeline without compiling it again

#### Scenario: Invalid values in a document

- **WHEN** an edit supplies a sky fraction outside [0, 1] or a negative reach
- **THEN** validation identifies the affected entity, component and field before publishing the edit

#### Scenario: Relighting a previously illuminated view

- **GIVEN** a displayed room lit by a hemisphere and a local fixture that has since left the visible set
- **WHEN** an update introduces a new indoor lighting layout and is prepared before display
- **THEN** the renderer SHALL preserve the active lighting layout during preparation so the first updated draw reuses its prepared physical pipelines
- **AND** absent fixtures SHALL contribute no energy

### Requirement: Preserve the visible spatial submission across passes

The renderer SHALL preserve the selected root order, visible descendants,
off-screen shadow casters and last successfully displayed pick sample when
skipping hidden roots. Preparing or drawing a view SHALL preserve the
complete scene for subsequent views and editor callbacks.

#### Scenario: Alternate views and recover from a skipped draw

- **WHEN** two cameras show disjoint content and one draw is culled or interrupted
- **THEN** the next camera draws its own complete selection and a pick observes the last successful display

#### Scenario: Draw with helpers

- **WHEN** an editor inspector attaches visible helpers
- **THEN** they appear in the displayed color pass and stay out of the prepass, screenshots and pick sample

### Requirement: Reuse WebGL2 programs across ordinary local light changes

With fixed materials, geometry, render passes, device and shadow layout, the
WebGL2 renderer SHALL reuse warmed physical lighting programs as admitted
unshadowed point and spot lights change count, identity, position or color.
It SHALL obey the same layer, intensity, range, cone and priority rules as
the other spatial views.

#### Scenario: Move through a field of local lights

- **WHEN** a view renders a pair, one light, the tier limit, zero lights and the pair again
- **THEN** every view reflects its admitted lights and the transitions after the first draw link zero extra programs

#### Scenario: Use shadowed and unshadowed lights together

- **WHEN** a local light starts casting a shadow or loses its shadow slot
- **THEN** each admitted light contributes once and only real shadow maps consume shadow samplers

### Requirement: Persistent directional occlusion from a baked depth field

A directional light MAY declare a baked shadow texture for fixed geometry. A visible receiving surface SHALL use the field outside the live shadow budget. The transition SHALL blend the two visibility estimates without applying the same blocker twice. Other lights and emission SHALL keep their own intensities.

#### Scenario: A roof remains visible across the shadow range

- **WHEN** a camera approaches a room shaded by a roof and lit through a real opening
- **THEN** the roof blocks its sun beyond the real-time range and a clear opening admits light
- **AND** moving through the fade retains occlusion and allows nearby moving shadows

#### Scenario: Independent views and targets

- **WHEN** one view disables shadows or a surface opts out of receiving them
- **THEN** its direct light stays unoccluded and other views retain their own shadow settings
- **AND** a project without a field spends no additional texture unit in its Web materials

#### Scenario: Sparse pages

- **WHEN** the projected sample lies outside the field or on an empty page
- **THEN** its baked visibility is one and subsequent frames reuse the resident array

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

### Requirement: Animated shoreline material

An authored water surface SHALL use the completed opaque depth to vary transmission, color and contact detail at the bank. Its wave pattern SHALL follow the shared wind direction, strength and presentation time. The material SHALL replace the selected surface in a single draw per eligible primitive on WebGL2, WebGPU and native spatial views.

#### Scenario: A stream below a bridge

- **WHEN** the bed slopes below the water next to a raised deck and the wind changes
- **THEN** the bed remains visible in shallow water and gradually loses contrast in deep water, the surface responds to the wind and the deck remains in front
- **AND** support queries distinguish the deck, the water footprint and dry land at their physical elevations throughout the animation

#### Scenario: An object beside the water

- **WHEN** a visible opaque object rises from a sloping bed and a current or a gust moves across it
- **THEN** the surface uses the view's opaque color and depth for a broken reflection and a refracted bed
- **AND** foreground colors stay out of the refracted bed, unresolved rays use the incident sky and the water tint leaves incident highlights independent of the bed color

#### Scenario: Overlapping ripples at a bank

- **WHEN** raindrops and an interaction reach the same water while the camera moves
- **THEN** bounded rings expand from their contacts, fade with their ages and stay clipped to the visible water
- **AND** a held sample reproduces the same rings and a replacement scene inherits no old contacts

### Requirement: Weather on lit surfaces

An opted-in camera SHALL apply wetness, puddles and snow to lit opaque surfaces in linear light before projected marks. The response SHALL use the surface orientation, material, accumulated weather and local shelter. It SHALL preserve geometry, depth, coverage, emission and other cameras' weather.

#### Scenario: A wet dock and sheltered floor

- **WHEN** a rainstorm wets a porous bank, timber, metal and a depression next to a room whose roof is hidden for display
- **THEN** exposed materials darken and become smoother according to their response, low points hold water and the sheltered floor stays dry
- **AND** removing the roof exposes the floor and drying the scene restores its original appearance

#### Scenario: A snowy step

- **WHEN** a footprint overlaps snow on a lit floor and a wall faces sideways
- **THEN** the mark remains visible over the snow while the steep wall stays free of snow

#### Scenario: Independent views and correction

- **WHEN** two cameras alternate weather samples, the scene is restored or a surface binding is replaced
- **THEN** each refreshed view uses its current input and fresh geometry without leaking the other view's response

### Requirement: Editable named terrain surfaces

A game SHALL be able to replace an application's named heightfield using a complete immutable value. A terrain tile SHALL reflect the current height and optional sRGB vertex tints in both spatial renderers. The shared height query SHALL interpolate the triangles of the full-resolution source and distinguish positions outside the field.

#### Scenario: A saddle beneath a prop

- **WHEN** a game samples either side of a non-planar cell, its shared diagonal and the outermost source edge
- **THEN** the sampled height agrees with the corresponding full-resolution triangle at each point
- **AND** a sample beyond the rectangle reports no surface

#### Scenario: Looking up an optional survey

- **WHEN** a named heightfield has yet to be registered or has been removed
- **THEN** an optional lookup returns undefined and a required tile lookup still reports the missing source

#### Scenario: Replacing one source under multiple views

- **WHEN** a preview replaces one named source with a painted rise, then restores its previous value
- **THEN** color, depth and displayed geometry reflect each value in order
- **AND** obsolete buffers are retired without changing other named fields or another application

#### Scenario: Existing unpainted sources

- **WHEN** a game registers a heightfield with no tint array
- **THEN** existing material appearance, tile seams, stride and level selection are preserved

### Requirement: World-space terrain sampling

Given the inverse world transform of a heightfield, a game SHALL be able to query the highest world Y on its full-resolution triangles at a specified world X and Z. This query SHALL be independent of rendering, physics backends, level of detail and the sign of world Y.

#### Scenario: A tilted or sheared survey under a vertical line

- **WHEN** the inverse transform maps a world vertical line across cells or through both triangles of one cell
- **THEN** the query returns the highest intersection with the same 01–10 triangles as local height sampling
- **AND** it includes an intersection on the perimeter and reports no surface if the line misses the field

#### Scenario: An upright survey under a transformed parent

- **WHEN** the local X and Z of a vertical line are independent of world Y
- **THEN** one local height sample determines its world Y, including parent translation and nonuniform scale

### Requirement: Clipped terrain rays in simulation

A fixed step SHALL be able to find the nearest eligible front-facing intersection of a world ray with the full-resolution terrain triangles using the inverse world transform and the original ray parameter. Both ends of the clip interval SHALL be inclusive. The query SHALL run without a graphics or physics backend.

#### Scenario: A narrow ridge hides a second surface

- **WHEN** a clipped ray enters the sheet on a steep triangle and hits another front-facing triangle farther away
- **THEN** the first hit is returned even when the ray starts above a different cell
- **AND** clipping away or excluding the first hit returns the next eligible front face

#### Scenario: Transform a sheet and clip the ray

- **WHEN** a ray meets an edge or face of a tilted or nonuniformly scaled sheet at either clip endpoint
- **THEN** the query preserves that contact and its original world parameter
- **AND** a ray with no direction, a coplanar ray on a flat sheet or a ray missing the sheet reports no hit

### Requirement: Select skinned equipment on a live actor

A model instance SHALL select its visible outfit by absolute equipment flags. Every visible part SHALL follow the actor's current pose, including blended clips and procedural joint corrections. Changing equipment SHALL preserve the actor, playback phase, layers, socket transforms and other instances' selections. All passes and spatial queries SHALL use the visible triangles at their own display sample.

#### Scenario: Equip while moving

- **WHEN** a character changes clothes mid-stride while swinging a socket-bound tool and another character wears a different outfit from the same model
- **THEN** the first character keeps its stride and grip and the second keeps its own pose and outfit
- **AND** restoring an earlier selection reproduces the same visible parts at the same animation time

#### Scenario: Switch between two camera refreshes

- **WHEN** a live camera refreshes after an outfit change while a portrait keeps its published picture
- **THEN** the live color, shadows, local outlines, picking and surface samples use only the newly selected triangles and the held picture retains its prior geometry
- **AND** a saved surface location cannot silently move to a different part after a topology change

### Requirement: Bounded outfit rendering cost

Compatible parts SHALL share vertex storage and the actor's pose. Preparing a model SHALL bound the cost of independent selections. Repeated switches among resident selections SHALL reuse index views without rebuilding geometry, loading another body or uploading extra palettes for additional cameras.

#### Scenario: Switch three independent items repeatedly

- **WHEN** an opaque single-material character toggles each combination of three items in two views
- **THEN** each view submits one skinned color draw for that character, the two views share the pose and the model owns one copy of its vertex data
- **AND** a repeated cycle through the selections has stable geometry residency and final release retires the owned buffers

### Requirement: Shared building spaces

A game SHALL be able to identify rooms, outside decks and stair connections in the same spatial coordinates, by building, part and floor. Support and coverage queries SHALL respect composed affine transforms, explicit floor holes and the current physical structure. Results SHALL be deterministic before any model loads and independent of camera visibility.

#### Scenario: A stairwell under a roof

- **WHEN** two rooms, a balcony and a flight share a rotated and scaled parent and a player climbs through a hole in the upper slab
- **THEN** the rooms report distinct floors at the same horizontal position, the stairwell exposes its treads, the balcony stays outside, and the roof shelters both rooms
- **AND** the adjoining deck on the same floor identifies its own building

#### Scenario: Remove and replace a ceiling

- **WHEN** a builder removes one ceiling panel from a stack of three and then restores a checkpoint with the old layout
- **THEN** the nearest covering panel advances to the next surviving layer and returns to the restored one, while adjacent panels and openings keep their own coverage
- **AND** removing the last overhead panel exposes only its footprint to weather

#### Scenario: Invalid structure

- **WHEN** a part uses an unusable spatial basis or a passage names a missing room
- **THEN** creation reports the offending identifier and invalid input before publishing a partial structure

### Requirement: Propagation between spaces

A game SHALL be able to query connections through openings and stairs, and check vertical transmission across surviving layers. Physical changes to a door, window, wall or floor SHALL affect passage and sound according to the current opening, independently of drawing a section. Aligned holes SHALL transmit through every open layer until a solid surface intervenes.

#### Scenario: Door and stairs

- **WHEN** two rooms have a door, a window and a stair connection to another storey and the door closes
- **THEN** the door stops admitting walkers and its sound transmission changes, the window retains its own transmission, and the stair linkage still reaches its landing

#### Scenario: Open a shaft

- **WHEN** the middle floor of a shaft is intact and the upper floor is open, then the middle panel is dismantled
- **THEN** the intact layer first blocks direct transmission and the aligned openings then expose the lower floor, while an offset opening stays blocked

### Requirement: Storey sections and shadow-only drawables

A section SHALL identify the selected building and floor, preserve lower geometry behind real holes, and leave unrelated buildings intact. A shadow-only drawable SHALL contribute to eligible shadow maps and stay out of the camera image, depth and displayed picking on WebGL2, WebGPU and native views. The existing visibility, layer, casting and shadow reach policies SHALL still apply.

#### Scenario: Step between floors in connected buildings

- **WHEN** the selected floor advances at the chosen point along a flight beside another building
- **THEN** the upper floor becomes visible, foreground walls can use a section, lower geometry remains available through the stair opening and the neighbouring roof stays whole

#### Scenario: Approach a cut roof

- **WHEN** a camera enters the bounds of a roof set to shadow-only and a second camera draws the same scene
- **THEN** both views expose the interior, only visible receivers can be picked and the intact roof casts eligible shadows even at zero camera distance
- **AND** disabling casting, exceeding the independent shadow reach, hiding the drawable or removing it suppresses those shadows

#### Scenario: Change a retained instance

- **WHEN** a repeated model switches between full visibility and shadow-only presentation and then leaves the world
- **THEN** the other instances retain their own visibility and a new occupant of the released slot inherits no section state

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

### Requirement: Ordered spatial supports

Given world-space X and Z, a support query SHALL return the highest eligible contact at or below the requested height ceiling. Given a finite clipped ray, it SHALL return the nearest eligible contact. Both queries SHALL report a world point, a unit geometric normal, a stable source ID, a surface kind, a material and a floor. An empty selection SHALL yield a miss. Equal contacts SHALL follow supplied surface order.

#### Scenario: A roof terrace above a room

- **WHEN** a lower room, a stair tread and an outdoor landing overlap in plan and the caller selects a level or a ceiling
- **THEN** the returned point belongs to the highest permitted support, respects openings and follows its current affine basis
- **AND** removal or restoration of that support changes the answer on the same simulation step

#### Scenario: A bridge above a river

- **WHEN** the caller includes water and aims through a gap between sloping banks and bridge planks
- **THEN** the nearest eligible surface wins within both ray limits, and a solid-only sample excludes the water

#### Scenario: A crest emerges through a deck

- **WHEN** the authored terrain and a level board overlap, and the terrain crosses the ray in front of the board
- **THEN** the first terrain triangle gives the point and normal, even if the next contact on the board lies in another placement cell

### Requirement: Support of a level rectangular base

The system SHALL measure the highest point of full-resolution terrain triangles inside a world-axis-aligned rectangular base, respecting its inverse world projection and the terrain perimeter.

#### Scenario: A slope along one edge

- **WHEN** the highest contact is the intersection of a diagonal mesh edge with the side of a base under a rotated, nonuniformly scaled parent
- **THEN** the resulting height clears the crest even when it lies above the sampled centre and all four corners

### Requirement: Support-relative display attachment

A model with a local support point SHALL follow the sampled height at the transformed foot. The system SHALL account for shared transformed ancestors exactly once, preserve all linear basis terms and keep the authored pose intact. A change to only nearby height samples SHALL limit resampling to affected feet.

#### Scenario: A branch carries both a surface and props

- **WHEN** an author lifts, rotates or scales a shared parent and changes a few samples on the surface
- **THEN** each attached branch receives its displacement relative to the shared ground plane once, its children retain their local poses and remote feet keep their previous results

#### Scenario: Replacement and restoration

- **WHEN** an immutable surface revision is replaced or restored, or a different scene reuses the same object identifiers
- **THEN** every result agrees with a fresh query from that occurrence and the simulation state retains its original transforms

#### Scenario: Props on a separately carried bridge

- **WHEN** a deck moves with a branch above an independent survey
- **THEN** the deck and the survey compete at each foot, and the branch’s rise contributes once even when the edited ground overtops the deck

### Requirement: Contact-aligned decal placement

A game SHALL be able to place a projected decal at a world point with a nonzero normal, positive projection depth and an optional roll in radians. Its local negative Z SHALL project inward, with the contact halfway through the volume. The frame SHALL be orthonormal. On level ground the top edge SHALL point toward negative world Z at zero roll. Positive roll SHALL rotate around the outward normal.

#### Scenario: Place marks on a slope and a wall

- **WHEN** a game projects marks on a sloped floor, a vertical wall and a ceiling at two roll angles
- **THEN** each projection includes its contact at the centre of its box and points into the receiver
- **AND** roll rotates the art in the tangent plane without changing its centre, scale or projection direction

#### Scenario: Reject an undefined projection

- **WHEN** the supplied point, normal, roll or depth is non-finite, the normal has zero length or depth is nonpositive
- **THEN** placement reports the offending input before a projector can receive an invalid transform

### Requirement: Shared weather and accumulated cover

A spatial weather sample SHALL expose world wind direction, speed, gust and elapsed time, rain and snow intensities, wetness and settled snow. Wetness and snow SHALL evolve with elapsed weather time, independent of display rate. Dry weather SHALL reduce residual moisture and thawing SHALL release moisture from snow. Replaying the same weather history SHALL reproduce the same cover.

#### Scenario: A front passes during a wait

- **WHEN** a rainy interval followed by a dry interval runs once in fixed steps and once by advancing directly to each weather boundary
- **THEN** rain stops before the ground dries, the exposed ground dries progressively and both runs reach the same cover

#### Scenario: Pause and restore a storm

- **WHEN** a saved winter storm is paused, warmed until the snow melts, then restored
- **THEN** the restored wind, precipitation and snow agree with the saved sample and the pause advances none of them

### Requirement: Exposed precipitation and drainage

Spatial rain and snow SHALL use physical building coverage and the highest surface at their landing points. View cutaways SHALL preserve physical shelter and keep exterior marks from projecting into the revealed room. Exposed roof edges SHALL shed drops during rain. Presentation work SHALL be bounded and release its bindings with the scene.

#### Scenario: Stand under a cutaway next to an open terrace

- **WHEN** the camera hides the ceiling above a room adjoining an open balcony or roof terrace
- **THEN** the room stays dry, rain and snow land on the exposed upper surface and rain drains at exposed edges

#### Scenario: Open a courtyard and restore a different roof

- **WHEN** a courtyard is roofed, its overhead slab is destroyed and a different saved structure with the same edit count is restored
- **THEN** precipitation enters only through the currently open area and no stale occluder or drip survives restoration

#### Scenario: Walk over a bridge

- **WHEN** rain crosses a bridge and adjacent open water and the camera moves
- **THEN** bridge impacts stay on the deck, water impacts reach the wave source and existing impacts remain anchored in world space

### Requirement: Contact response on exposed surfaces

Weather response SHALL account for surface normal, relief, material absorption and shelter. Snow SHALL settle on exposed upward faces. Saturated low spots SHALL collect more water than drained surfaces. Contacts in pooled water SHALL raise splashes and contacts in snow SHALL leave oriented, fading footprints on the contacted support.

#### Scenario: Walk from a hollow into a house

- **WHEN** an actor steps in a saturated hollow, on a drained slope and under an intact roof
- **THEN** the hollow splashes, the slope drains and the sheltered floor has no precipitation response

#### Scenario: Retrace steps in snow

- **WHEN** an actor crosses exposed snow, enters a covered floor and restores an earlier step
- **THEN** prints follow the contacting feet on the snowy surface, the covered floor receives none and the restored view contains no future tracks

### Requirement: Live spatial selection

An Outline3D SHALL select one entity or its ChildOf subtree in the same World. The nearest active rule SHALL apply to each drawable. An empty part selects the whole drawable. A named part selects only matching model geometry. Each view SHALL honor the displayed pose, active level of detail, visible layers, masked coverage, clipping and instance identity. Shadow-only draws and blended surfaces SHALL contribute no selection.

#### Scenario: Select an actor with equipment

- **WHEN** an actor wearing a skinned coat holds an item while two cameras view different layers
- **THEN** the outline follows the displayed pose and visible equipment in each view without seams across overlapping parts or a second animation sample
- **AND** reparenting the item updates its membership on the next draw

#### Scenario: Select a local part of a repeated model

- **WHEN** a named part of one model shares an instanced draw with other occurrences and a second part shares its material and primitive
- **THEN** only the named triangles of that occurrence contribute and the other occurrences keep their appearance
- **AND** removing the selection, changing the displayed model or reusing the entity slot cannot leave a stale outline

#### Scenario: Independent view visibility

- **WHEN** matching numeric entity IDs occur in both Worlds and a model is a shadow-only caster in one view, clipped in a second and visible in a third
- **THEN** only the eligible instance in its selected World contributes its visible geometry, independent of view order

### Requirement: Occlusion and display width of spatial selections

Outline3D SHALL draw the exterior of selected opaque and masked geometry in an sRGB color at a width of 0 to 127 physical pixels. Width zero or two zero opacities SHALL disable the request. Opacity and occludedOpacity SHALL each be absolute values in [0,1]. Occluded opacity defaults to zero. A solid foreground at the source sample or the outline pixel SHALL select the occluded opacity.

#### Scenario: Move the camera and cross a wall

- **WHEN** a selected model moves behind an opaque wall in perspective and orthographic views at different distances
- **THEN** its visible exterior keeps the requested pixel width, a fully hidden model contributes no visible line by default and the wall remains intact
- **AND** a positive occluded opacity reveals only the hidden exterior at that opacity

#### Scenario: Resolve nearby selections

- **WHEN** outlines of different colors reach the same exterior pixel
- **THEN** the nearest silhouette supplies its style, with equal distances resolved by higher priority, then game World before presentation World and lower owner ID
- **AND** selected interiors retain their original appearance

### Requirement: One composed skeletal sample per actor

Every current view, shadow, attachment and displayed pick at the same sample SHALL share the final layered actor pose. A held view SHALL preserve its last published sample. Diagnostics SHALL distinguish pose evaluations, palette uploads and draws per actual primitive. Layer count SHALL add no duplicate model instances.

#### Scenario: Two views during a reaction

- **WHEN** a camera and a live portrait see a reacting actor while a third view holds a previous image
- **THEN** one current evaluation supplies both live views, the hand socket, shadow and live pick, while the held pick matches its older image
- **AND** the draw report charges visible primitives by pass and a hidden actor with no pose consumers adds no skeleton clone or upload

#### Scenario: Late model and changed skin

- **WHEN** a model finishes loading after a crossfade starts and a compatible skin is selected during replay
- **THEN** the model joins the current layered phase, retains actor-local weights and has no stale palette or attachment after restore

### Requirement: Same-frame socket effects

The system SHALL expose named frame positions for input, scene bindings, pose inputs, animation, direct model clocks, socket consumers, visual effects and transforms before collecting views. Effects started from a solved socket SHALL appear on that display regardless of plugin registration order.

#### Scenario: First displayed shot

- **WHEN** a moving operator changes stance and fires, and a socket callback creates the tracer and starts the flash
- **THEN** the first displayed tracer and the age-zero flash share that frame's world-space muzzle
- **AND** presentation anchors include current parent and local transforms while simulation anchors use displayed interpolation
- **AND** current shield breaks appear on the same display, with transforms available to cameras before drawing

#### Scenario: Pause and advance a live play

- **WHEN** execution pauses during a play, advances one manual step and resumes
- **THEN** paused displays hold the play, the manual step advances it once and normal playback resumes without a duplicate trigger or elapsed-time burst
- **AND** a timeline seek discards obsolete plays

### Requirement: Bounded dormant actors

An actor needed by any active view SHALL remain resident. Hidden actors SHALL stop drawing and uploading palettes while retaining private resources within declared limits. Eviction SHALL select idle, unreferenced actors deterministically and preserve their logical bindings. Destruction or replacement SHALL retire the affected identity.

#### Scenario: Hide and reveal a crowd

- **WHEN** 32 warmed actors alternate visible and hidden 100 times within budget, with one visible only in a second camera
- **THEN** no skeleton is cloned again, hidden actors submit no work and the second view keeps the correct sampled pose
- **AND** explicitly hiding the entire world on the title screen removes its spatial and shadow draws

#### Scenario: Evict and reload under pressure

- **WHEN** idle actors exceed a time, count or byte limit and one source changes while a reload is pending
- **THEN** the least recently used eligible actor retires first with full identity breaking ties, live readers retain shared assets and a late completion cannot resurrect a destroyed or replaced instance

### Requirement: Stable instance capacity and transparent order

Batches SHALL retain sufficient capacity across small count fluctuations, expose allocation and upload costs and preserve per-view ordering, shadow participation and full picking identity. A draw incompatible with the batch SHALL report the reason for separate submission.

#### Scenario: Cross a capacity boundary

- **WHEN** a warmed 64-slot plant batch alternates between 63 and 65 visible instances, including deletion and slot reuse
- **THEN** only the first increase grows storage, the report separates capacity from live instances and draws, and every pick identifies the correct current plant

#### Scenario: Interleave blended materials

- **WHEN** two cameras see 98 overlapping translucent objects with alternating materials, reflected geometry and a separately posed actor
- **THEN** each view matches individually depth-sorted reference pixels and selection, including after the camera order reverses

#### Scenario: Replay a full battle

- **WHEN** the fixed 32-unit trace runs at 1280 by 720 with unchanged visibility, shadows, events and quality
- **THEN** mean draws are at most 65 at idle, 90 in combat and 95 during cutaways, with submitted instances and triangles reported separately

### Requirement: Receiver-filtered spatial decals

Projected decals SHALL apply within a bounded local negative-Z box using the visible receiver's depth, layer, receiver mask and facing threshold. They SHALL observe authored order with stable identity ties. Lighting and normal contributions SHALL survive the selected path or require an explicit authored alternative. Depth bias SHALL preserve world coordinates.

#### Scenario: Footprints across an outpost

- **WHEN** ten ordered decals overlap slopes, a masked wall and open sky over a 130 metre depth range
- **THEN** the visible eligible ground carries the ordered result, the wall back and sky stay clean and changing bias leaves the reconstructed footprint position fixed

#### Scenario: Missing receiver support

- **WHEN** a target can only overlay color for a decal requiring a normal change
- **THEN** preparation selects the named acceptable alternative or identifies the decal and missing capability before drawing

### Requirement: Per-view cutaway coverage

Each view SHALL accept one set of independent foci and cut only marked groups between their assigned focus and the camera within the requested screen radius. Each focus SHALL have a nonzero 32-bit group mask. Each group SHALL belong to at most one focus. Hard clipping, stable dithering and stencil coverage SHALL agree across depth, color and displayed picking. Shadows SHALL follow the declared keep or match policy. Loss of a valid focus SHALL restore intact coverage.

#### Scenario: Look through different parts of one roof

- **WHEN** two seats orbit a marked roof from four headings with different foci and an unmarked low wall in front
- **THEN** each seat sees and picks through its own opening, surviving fragments still occlude, the wall stays intact and the held portrait keeps its published coverage
- **AND** keep casts the intact roof shadow and match casts the cut silhouette

#### Scenario: Remove the focus

- **WHEN** a focus moves behind the eye or disappears during a fade, then the camera has no marked occluder
- **THEN** the surface returns to full coverage and a clear view adds neither another camera nor a color capture

#### Scenario: Independent openings in one view

- **WHEN** a view submits roof, foliage and foreground groups with different positions, radii and fade durations, then reorders them and loses one focus
- **THEN** surviving groups keep their own coverage and fade progress, the missing group closes, and clearing the set restores every surface

#### Scenario: Ambiguous group assignment

- **WHEN** two foci request a common group or one surface spans two focus masks
- **THEN** the renderer identifies the view and conflicting groups before drawing, even if a focus cannot be projected

#### Scenario: Reject an invalid focus set

- **WHEN** a submission includes a zero, fractional, nonfinite or out-of-range mask
- **THEN** the renderer reports the view and invalid value and preserves the previous set and its fade progress
- **AND** signed and unsigned representations of the same 32 bits select the same groups

#### Scenario: Require stencil

- **WHEN** an authored stencil cutaway runs on a target without stencil
- **THEN** only a declared dither alternative may replace it, otherwise preparation reports the view, group and unavailable feature
