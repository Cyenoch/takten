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

Spatial playback SHALL bound live instances, compatible batches and geometry independently under the selected quality policy. It SHALL share immutable sources, retire per-play state on cancellation or expiry and recover the current sample after device replacement. A recipe's outputs SHALL share particle rows across views while preserving view-local ordering, depth and picking.

#### Scenario: Limit copies and restore the display

- **WHEN** a quality limit reduces decorative geometry, one of two plays ends and the device is restored during the survivor's unfolding motion
- **THEN** the cost report names the affected layer and limit, the surviving effect resumes at its current age with valid textures and closing the last play releases its owned resources

#### Scenario: Orbit and replace the device

- **WHEN** opposite views observe a mesh, billboard, plane, beam and ribbon from the same emitter before and after device loss
- **THEN** the particle clock advances once per tick, each view agrees with its own transparent reference and displayed pick, and the recovered frame resumes the current sample with valid resources

#### Scenario: Play two bursts through the example

- **WHEN** a player triggers two compatible 25-copy effects together in the standalone 3D example at low quality with other budgets available
- **THEN** all 50 copies appear, the report records fewer batches than instances, and resetting during a tail releases it before a repeat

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

### Requirement: Full-Resolution Sky Background Role

The 3D renderer MUST sample `Sky3D.image` through a dedicated unprefiltered sky texture role preserving source resolution, equirectangular mapping, yaw rotation, and linear intensity without passing the visible background through `PMREMGenerator`.

#### Scenario: Sky3D renders sharp horizon and clouds without PMREM blur

- **WHEN** a camera defines `Sky3D` with an equirectangular image and `Environment3D` with an IBL image
- **THEN** `scene.background` receives the full-resolution equirectangular texture without PMREM downsampling
- **AND** `PMREMGenerator` runs only for `Environment3D` IBL prefiltering, with zero redundant PMREM allocation for `Sky3D`

#### Scenario: Shared Environment3D and Sky3D image reuses decoded source

- **WHEN** `Sky3D.image` and `Environment3D.image` reference the same texture handle
- **THEN** the renderer decodes the source image once, uses the full-resolution texture for `scene.background`, and prefilters it into a PMREM cubemap only for `scene.environment`

### Requirement: Procedural Physical Sky and Aerial Perspective

`Sky3D` MUST support an opt-in physical atmosphere mode that synthesizes sky radiance and distant aerial perspective from atmospheric scattering lookup tables driven by sun direction, ground altitude, Rayleigh/Mie scattering coefficients, ozone absorption, and turbidity.

#### Scenario: Dynamic time-of-day sky updates without pre-authored HDRIs

- **WHEN** a view enables `Sky3D` physical mode and rotates the primary directional light from zenith toward the horizon
- **THEN** the renderer updates compact transmittance, multi-scattering, and horizon-concentrated sky-view LUTs and renders continuous twilight color transitions with solar limb darkening

#### Scenario: Physical sky drives synchronized IBL updates on parameter change

- **WHEN** `Environment3D` binds its IBL source to the active physical sky and sun elevation changes beyond a configured angular threshold
- **THEN** the renderer updates the environment PMREM from the sky-view LUT without stalling per-frame rendering when parameters are unchanged

#### Scenario: Aerial perspective applies atmospheric in-scattering over distant geometry

- **WHEN** physical aerial perspective is enabled on `medium` or `high` quality tiers
- **THEN** distant opaque and transparent surfaces accumulate in-scattering radiance and optical transmittance sampled from the camera-aligned aerial-perspective volume LUT

### Requirement: Localized Reflection Probes with Parallax Correction

`@takten/graphics3d` MUST provide a `ReflectionProbe3D` component that supplies localized specular cubemap reflections and spherical-harmonics (L2) diffuse irradiance within an oriented box or sphere influence volume, supporting optional parallax-corrected box projection and smooth blend margins.

#### Scenario: Indoor mesh reflects local probe instead of outdoor sky

- **WHEN** a reflective metallic entity sits inside a `ReflectionProbe3D` box volume with higher priority than the global `Environment3D`
- **THEN** its specular IBL samples the local probe's parallax-corrected reflection cubemap and L2 diffuse irradiance instead of leaking the outdoor skybox

#### Scenario: Entity traversing a probe boundary blends smoothly

- **WHEN** a receiver moves across a `ReflectionProbe3D` blend margin toward an adjacent probe or exterior volume
- **THEN** the renderer interpolates specular and diffuse IBL weights smoothly by normalized signed distance inside the margin without hard reflection popping

#### Scenario: Probe budget degrades cleanly by quality tier

- **WHEN** a scene places more active `ReflectionProbe3D` volumes than the active quality tier permits per view
- **THEN** the renderer deterministically selects the highest-priority, nearest in-frustum probes within tier budget and falls back to global `Environment3D` beyond that cap

### Requirement: Physically based rectangular area lights

On WebGL2 and WebGPU, `Light3D` SHALL support `kind: "rectArea"` with positive finite `width` and `height` in metres. Standard and physical surfaces SHALL receive cosine-weighted diffuse light and GGX specular reflections from the local −Z face. Dimensions default to one metre. A rectangular emitter SHALL use its sampled orientation, including roll, and contribute no shadow maps.

#### Scenario: Glossy and matte receivers

- **WHEN** a long rectangular panel faces a glossy and a matte receiver
- **THEN** the glossy highlight follows the panel's width and roll, greater roughness broadens the highlight and the diffuse response falls off gradually away from the panel
- **AND** turning the emitting face away removes the direct contribution

#### Scenario: Invalid rectangular light dimensions

- **WHEN** an authored or runtime dimension is non-positive or non-finite at stored precision
- **THEN** validation identifies the owning entity and the invalid field
- **AND** a corrected emitter participates in the next valid view

### Requirement: Independent per-view area light admission

A view SHALL admit at most 0, 4 or 8 rectangular emitters on low, medium or high quality, independently of local light and shadow budgets. Apply layer, intensity and oriented frustum tests before ranking by priority, projected contribution, world domain and entity. Report each admission or rejection. A native wgpu view SHALL identify panels outside its device capabilities and preserve its other lights.

#### Scenario: Mixed view at the local light limit

- **WHEN** a high quality clustered view contains eight visible panels and 256 eligible point and spot lights
- **THEN** all 264 lights remain eligible, each shadowed light contributes once and a ninth, lower priority panel is omitted

#### Scenario: Camera or tier changes

- **WHEN** a panel crosses a frustum edge or its layer is hidden in a second view
- **THEN** the first view considers the whole oriented panel and the second excludes it
- **AND** low quality omits all panels while retaining the four highest-ranked eligible local lights

#### Scenario: Native renderer receives a rectangular light

- **WHEN** native wgpu receives an active panel on a visible layer at medium or high quality
- **THEN** lighting diagnostics identify the panel as `unsupported` and the native light list contains only supported emitters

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

### Requirement: Physically based spatial tone mapping options

`Environment3D.toneMapping` SHALL support `"linear"`, `"neutral"` (Khronos PBR Neutral), `"agx"` and `"aces"` across both WebGL2 and WebGPU. `"neutral"` SHALL preserve low-to-mid luminance hues without hard-clipping bright highlights, `"agx"` SHALL smoothly compress high-energy lights without hue inversion, and `"linear"` SHALL provide unmapped linear transfer for reference scenes.

#### Scenario: High-intensity emissive and sunlight across tone mappers

- **WHEN** a lit scene with saturated diffuse swatches and a bright emissive sphere (`radiance > 8.0`) renders under `"linear"`, `"neutral"`, `"agx"` and `"aces"` on WebGL2 and WebGPU
- **THEN** `"neutral"` matches authored sRGB swatch colors while compressing the bright sphere smoothly, `"agx"` desaturates extreme highlights cleanly without clipping or neon hue shift, and WebGL2 and WebGPU agree within tolerance for every mode

#### Scenario: Migrate the previous neutral setting

- **WHEN** a version 1 document loads a complete environment with an omitted or explicit `"neutral"` curve, or an override explicitly sets `"neutral"`
- **THEN** the migrated setting is `"linear"`, old `"aces"` values survive, and sparse overrides without a curve continue to inherit it
- **AND** a new environment defaults to Khronos PBR Neutral, while a camera without an environment uses linear output

### Requirement: Specular ambient occlusion and half-resolution GTAO

Lit materials SHALL apply roughness- and view-dependent specular occlusion to indirect reflections. At medium and high quality, `Environment3D` SHALL support half-resolution Ground-Truth Ambient Occlusion (GTAO) with depth-aware cross-bilateral upsampling. The renderer SHALL combine ambient visibility from the material and view once before evaluating indirect lighting. Direct illumination SHALL retain its full intensity.

#### Scenario: Set the radius and strength of ambient shadows

- **WHEN** a view opts into GTAO by setting `aoStrength` above its default of zero
- **THEN** the strength scales occlusion over [0, 1] and the world-space radius `aoRadius` defaults to 0.75 metres

#### Scenario: A view uses ambient occlusion without a sun

- **WHEN** a medium or high quality view enables GTAO with ambient lighting and no active shadow-casting directional light
- **THEN** the renderer applies ambient visibility at opaque contacts with a shared depth prepass and two half-resolution targets rounded up on odd dimensions, preserving eight-bit normalized visibility in each target alongside the bent normal when present
- **AND** switching the feature off releases its attachments and preserves any remaining reader of the shared prepass

#### Scenario: Crevice grounding and indirect specular suppression

- **WHEN** a glossy metallic-roughness prop with an `aoMap` rests inside a shadowed architectural corner with GTAO enabled at medium and high quality
- **THEN** contact creases darken smoothly in indirect diffuse and specular lighting without halo bleeding across foreground depth discontinuities, direct sunlit areas keep full direct radiance, and low quality disables GTAO with zero extra passes

### Requirement: Physically based jittered volumetric raymarching

Volumetric fields SHALL integrate participating media using deterministic screen-space IGN ray-start jittering, energy-conserving analytical step integration (`(S - S * T) / sigma_t`) and configurable Henyey-Greenstein directional phase scattering (`g`). Static or CPU-supplied 3D volume textures SHALL also support a WebGL2 `sampler3D` raymarch presentation path.

#### Scenario: Low-sample backlit smoke plume on WebGL2 and WebGPU

- **WHEN** a bounded smoke and fire volume with 16 raymarch steps and positive forward-scattering asymmetry (`g = 0.6`) is viewed backlit by a directional light
- **THEN** slice banding is suppressed compared to unjittered stepping, optical density remains energy-conserving across step-count changes, backlit edges show forward-scattering brightening, and WebGL2 `sampler3D` renders matching transmittance within tolerance

#### Scenario: Restore a supplied volume after device replacement

- **WHEN** an application supplies or updates a linear RGBA8 grid through `bindVolumeTexture`, then replaces the device or switches from WebGPU to WebGL2
- **THEN** the same handle retains the last complete grid, reads heat from green and density from blue, and draws through the camera's current opaque depth
- **AND** a malformed update preserves the committed grid, and releasing the handle retires its texture and any unshared capture on the next frame

### Requirement: MSAA Preservation Across Destination-Reading Blends

The 3D renderer MUST preserve multisampling on `picture.linear` when `Multiply` or `Subtract` blend readers are visible, resolving the multisampled linear target into a single-sample destination snapshot at reader barriers instead of disabling MSAA globally.

#### Scenario: Opaque geometry edges stay antialiased when a Multiply mesh enters the view

- **WHEN** a camera has MSAA enabled (`samples > 0`) and a transparent mesh using `BlendMode.Multiply` or `BlendMode.Subtract` enters the frustum
- **THEN** `picture.linear` retains its configured MSAA sample count without reallocating to `samples = 0`
- **AND** the destination reader receives a resolved single-sample snapshot matching prior opaque and preceding transparent draws

#### Scenario: Destination snapshot updates cleanly across multiple barrier readers

- **WHEN** two overlapping `Multiply` or `Subtract` meshes draw in sorted order on a multisampled view
- **THEN** each reader observes the resolved result including the earlier reader without framebuffer feedback errors on WebGL2 or WebGPU

### Requirement: Roughness-Mipmapped Opaque Scene Pyramid for Transmission

When any visible `MeshPhysicalMaterial` with `transmission > 0` or refracting `@spatial` shader samples the opaque background, the renderer MUST generate a roughness-filtered mip pyramid from the single-pass opaque capture without re-rendering opaque geometry.

#### Scenario: Frosted transmissive glass blurs background proportionally to roughness

- **WHEN** a physical material defines `transmission > 0`, `ior`, `thickness`, `attenuationColor`, and non-zero `roughness`
- **THEN** the renderer samples the mip level of the opaque scene pyramid matching surface roughness and applies Beer-Lambert volume attenuation across WebGL2 and WebGPU

#### Scenario: Opaque pyramid avoids redundant scene draws and frees memory when unused

- **WHEN** no visible material or shader requests roughness-filtered transmission or blurred opaque background
- **THEN** the renderer skips mip-pyramid generation and releases pyramid targets once idle, recording exact target bytes in `PhysicalResourceLedger`

### Requirement: Opt-In Weighted Blended Order-Independent Transparency

The 3D renderer MUST support opt-in Weighted Blended Order-Independent Transparency (WBOIT) on views and standard normal-blended transparent materials so overlapping translucent surfaces composite without camera-orbit popping or interpenetration sorting seams.

#### Scenario: Overlapping translucent shells render without orbit popping under WBOIT

- **WHEN** a view enables WBOIT and renders intersecting or nested `NormalBlending` translucent meshes
- **THEN** qualifying transparent draws render into dual accumulation and revealage MRT targets and resolve smoothly over the opaque color buffer regardless of draw order

#### Scenario: Non-qualifying blend modes and transmissive materials bypass WBOIT cleanly

- **WHEN** a WBOIT-enabled view also contains transmissive materials or `Multiply`/`Subtract` destination readers
- **THEN** only qualifying `NormalBlending` transparent materials enter the WBOIT pass, while transmissive and destination-reading materials execute in their ordered barrier pass without corruption

#### Scenario: Low tier or hosts without float MRT fall back deterministically

- **WHEN** a host lacks `halfFloatTargets` or multiple render target support required by WBOIT
- **THEN** the renderer falls back cleanly to sorted transparent rendering and reports the fallback in view diagnostics

### Requirement: Multi-Bounce GTAO and Bent-Normal IBL Occlusion

The GTAO pass MUST support albedo-modulated multi-bounce occlusion recovery and output a normalized view-space Bent Normal alongside scalar AO so diffuse and specular IBL lookups bend toward unoccluded directions instead of leaking sky reflections into crevices.

#### Scenario: Bright white corner avoids muddy gray over-darkening

- **WHEN** a high-albedo white interior corner renders with multi-bounce GTAO enabled
- **THEN** multi-bounce recovery lifts crevice luminance smoothly proportionally to surface albedo while keeping dark materials deeply shaded

#### Scenario: Occluded corner eliminates sky specular leak via bent normal

- **WHEN** a glossy object sits beneath an opaque overhang illuminated by bright sky IBL
- **THEN** the bent normal redirects specular and diffuse IBL sampling away from the overhang and attenuates blocked specular cones cleanly

### Requirement: Visibility-Bitmask Screen-Space Indirect Lighting (SSIL)

On `high` quality tier (opt-in per camera), the renderer MUST evaluate single-frame Screen-Space Indirect Lighting using hemisphere-slice visibility bitmasks with finite occluder thickness, gathering colored diffuse bounce radiance from the opaque color pyramid and filtering it with a depth-normal cross-bilateral pass.

#### Scenario: Brightly lit colored wall bounces colored indirect light onto adjacent white floor

- **WHEN** a sunlit saturated red wall stands perpendicular to a white floor in a view with SSIL enabled
- **THEN** pixels on the white floor near the wall receive soft red indirect diffuse radiance proportional to wall luminance and visibility without temporal ghosting

#### Scenario: Thin pillar or railing allows background bounce light to pass behind it

- **WHEN** a thin occluder sits in front of a bright surface along an SSIL slice
- **THEN** finite-thickness sector bitmasks mark only the thin solid angular span occluded instead of blocking the entire horizon behind it

### Requirement: Thin-Surface Translucency and Separable Screen-Space SSS

`Surface3D` MUST support opt-in subsurface scattering profiles (`"thin"` backlit translucency across all tiers and `"separable"` screen-space diffuse scattering on `high` tier) using `subsurfaceColor`, `subsurfaceRadius`, and optional `thicknessMap`, keeping specular highlights crisp and unblurred.

#### Scenario: Backlit foliage leaf transmits warm directional sunlight

- **WHEN** a double-sided leaf with `subsurfaceMode: "thin"` faces away from a directional light toward the camera
- **THEN** the leaf transmits attenuated directional radiance modulated by `subsurfaceColor` and `thicknessMap` on both WebGL2 and WebGPU

#### Scenario: Separable SSS softens skin terminator without blurring specular highlights

- **WHEN** a character face with `subsurfaceMode: "separable"` renders on `high` tier
- **THEN** horizontal and vertical depth-aware scattering blurs diffuse irradiance across the shadow terminator while specular highlights remain razor-sharp and background silhouettes do not bleed onto the face

### Requirement: Pooled Instancing for Blended 3D Particle Outputs

`ParticleDraws` (`packages/backends/render-pixi/src/three/particleOutputs.ts`) MUST render standard blended `billboard`, `quad`, and `mesh` particle bindings through pooled `InstancedMesh` buffers carrying per-instance color, opacity, and sub-UV attributes. Each binding owns its row data and can share a continuous submission with compatible bindings in a camera's transparent order.

#### Scenario: 200 translucent smoke billboards draw in a single instanced batch

- **WHEN** an emitter renders 200 visible blended billboards of the same winding with varying per-particle color, opacity, size, and rotation, with no intervening transparent surface
- **THEN** `ParticleDraws` writes all 200 particles into one pooled `InstancedMesh` sorted deterministically back-to-front per camera (or unsorted under WBOIT) and submits a single draw call with zero per-particle `Mesh` allocations

#### Scenario: Compatible emitters interleave in depth

- **WHEN** two emitters each contribute 200 translucent billboards with compatible material, geometry, layer and winding and opposite cameras see the rows in reverse order
- **THEN** each camera submits one draw containing all 400 rows in its own depth order and retains the tint, opacity, velocity and sheet frame of each row
- **AND** after the initial buffer upload only the active instance range is uploaded per view
- **AND** submission diagnostics include every source that contributes visible rows and exclude sources hidden by all cameras or retired before drawing

#### Scenario: A binding retires while another draw uses the same shape

- **WHEN** a billboard binding is cancelled while another binding and an ordinary plane still use the same shape
- **THEN** the retiring binding releases its private buffers and the shared vertex buffer remains live for the other draws

#### Scenario: Glass splits the same emitter differently in two views

- **WHEN** particles lie on both sides of a transparent pickable plane and only one camera includes the plane's layer
- **THEN** that camera submits particle runs on opposite sides of the plane with the plane still pickable
- **AND** the other camera draws one uninterrupted run with its own depth order
- **AND** cancellation or timeline replacement releases all instance buffers belonging to that binding

#### Scenario: Additive bursts intersect transparent surfaces

- **WHEN** two additive bindings overlap in depth on both sides of glass
- **THEN** compatible rows from both bindings can share a draw on each side independently while preserving the glass contribution

#### Scenario: Reflected meshes retain their visible faces

- **WHEN** normal and mirrored mesh particles intersect an opaque plane
- **THEN** each visible near face contributes to the image from either side of the plane

#### Scenario: Instanced particles obey quality-tier admission budgets and coverage diagnostics

- **WHEN** a burst exceeds the active quality tier's available triangle budget
- **THEN** `ParticleDraws` admits the deterministic age-stratified subset into the instanced buffer and reports exact admitted counts and limiting reasons in `ParticleOutputDiagnostic`

#### Scenario: One remaining drawable admits one complete instanced output

- **WHEN** the active quality tier has one drawable left and enough triangles for all requested rows
- **THEN** one standard instanced binding admits all its rows and consumes one drawable before per-camera ordering

### Requirement: Velocity-Stretched Billboards and Camera-Facing Ribbons

3D particle outputs MUST support velocity-stretched billboards (`stretchScale`, `minLength`) and camera-facing centerline ribbons that automatically orient quad width perpendicular to both the camera view direction and local segment tangent.

#### Scenario: Sparks stretch along world velocity without collapsing head-on

- **WHEN** a particle binding sets `billboardMode: "velocityStretched"` with `stretchScale > 0`
- **THEN** each billboard elongates along its projected screen-space velocity vector while clamping to `minLength` when moving directly toward or away from the camera

#### Scenario: Centerline ribbon expands cleanly toward each camera independently

- **WHEN** a `ribbon` or `strip` binding provides centerline points and `width` without explicit `edge` vectors across two active views
- **THEN** each view renders the ribbon facing its own camera with finite normals at sharp bends and break distances

### Requirement: Runtime Meshopt Decoding and Extension Validation

`packages/backends/render-pixi/src/three/modelLoader.ts` MUST register the bundled Meshopt decoder on `GLTFLoader`, permit validated `EXT_meshopt_compression` metadata on `bufferViews`, and enforce strict color-vs-data texture role checks across all supported glTF PBR extensions.

#### Scenario: Meshopt-compressed model loads cleanly without network fetches

- **WHEN** `loadModel` loads a compiled model declaring `EXT_meshopt_compression` and `KHR_mesh_quantization`
- **THEN** `GLTFLoader` decodes compressed buffer views locally through the bundled Meshopt decoder using `PlatformApi.fetchBytes` without opening external URLs

#### Scenario: Conflicting texture color-space binding in an extension fails explicitly

- **WHEN** a compiled model descriptor binds the same texture index to both an sRGB extension slot and a linear data slot
- **THEN** `checkBindings` rejects the descriptor with the offending texture index and path before GPU upload

### Requirement: Expanded PBR Material Maps on Surface3D

`Surface3D` in `@takten/graphics3d` and `Surfaces` in `render-pixi` MUST support `roughnessMap`, `metalnessMap`, `aoMap`, `aoMapIntensity`, `lightMap`, and `lightMapIntensity` texture bindings on `standard` and `physical` surfaces with linear data decoding for roughness, metalness, and AO maps.

#### Scenario: Surface3D binds linear roughness, metalness, and AO maps on primitives and slot overrides

- **WHEN** an entity configures `Surface3D` with `roughnessMap`, `metalnessMap`, and `aoMap`
- **THEN** `Surfaces.bind` samples all three maps in linear `"data"` role and attaches them to the Three.js `MeshStandardMaterial` or `MeshPhysicalMaterial` across WebGL2 and WebGPU

#### Scenario: Surface3D lightMap binds on UV1 without altering base albedo color space

- **WHEN** a mesh with `TEXCOORD_1` (`uv1`) defines `Surface3D.lightMap` and `lightMapIntensity`
- **THEN** the renderer samples the lightmap in linear/sRGB-decoded color space on `uv1` and modulates indirect diffuse irradiance without corrupting `uv0` albedo coordinates

### Requirement: Low-allocation pick staging and instanced GPU picking

Picking SHALL use the first displayed frame by default. Staging SHALL reuse unreferenced matrix, joint and instance buffers of sufficient capacity. Disabling picking SHALL skip display snapshots and implicit selection warmup. Picking an `InstancedMesh` batch SHALL render all instances in one instanced draw call using a per-instance ID attribute and shared ID material, and SHALL honor custom `@spatial` shader alpha-cutoff masks.

#### Scenario: A game disables displayed picking

- **WHEN** the renderer disables spatial picking and draws a 3D scene with masked surfaces
- **THEN** the color view is published without retaining pick coverage and a pick reports unavailable

#### Scenario: A display advances while a reader waits

- **WHEN** a camera presents new frames while a pick waits for an earlier read and a separate portrait is held
- **THEN** the waiting pick uses the picture at request time and the portrait keeps its last successful publication
- **AND** a discarded canvas composite or a screenshot cannot replace the displayed canvas sample

#### Scenario: Picking inside a 500-instance batch and custom masked surface

- **WHEN** a 3D view draws a 500-instance rigid prop batch and a custom `@spatial` masked surface for 120 frames with no picks, then issues picks hitting an instanced prop and a cutout hole in the custom surface
- **THEN** pick-free frames record zero per-frame picking buffer allocations, the instanced pick submits one instanced ID draw call identifying the exact hit entity, and picking through the custom shader's discarded hole resolves the object behind it

### Requirement: Opaque textured wall interior occlusion

`Interior3D` conservative occlusion culling SHALL accept opaque `Surface3D` box walls that carry `texture`, `normalMap` or `emissiveMap` bindings whenever `alphaMode` is `"opaque"`, facing is valid, and neither `Cutaway3D` nor a transparent/discard custom shader is attached, while reusing scratch math storage across frames.

#### Scenario: Textured opaque building hides interior props until doorway opens

- **WHEN** an `Interior3D` room enclosed by six textured opaque `Surface3D` walls contains props and a doorway `Opening3D` facing away from the camera, then the camera orbits around to look through the doorway
- **THEN** interior props are culled while the camera sees only the textured exterior walls, appear immediately when the doorway enters view, and changing a wall to `alphaMode: "mask"` conservatively admits the room

### Requirement: Analytic terrain tangents and continuous LOD vertex morphing

`heightfieldMesh` SHALL provide analytic tangents. `Terrain3D` SHALL morph interior heights and normals continuously with fixed edges and unchanged collision geometry. Zero morph band SHALL keep a fixed stride. Each view SHALL use its projection, raster size, minimum distance and pixel tolerance. Managed terrain SHALL retain frustum and range culling.

#### Scenario: Camera glides across terrain LOD morph band

- **WHEN** a perspective camera moves continuously across a normal-mapped `Terrain3D` tile's LOD transition range from `stride = 1` to `stride = 2` on WebGL2 and WebGPU
- **THEN** interior vertices morph smoothly without sudden silhouette popping or perimeter cracks between neighboring tiles, normal-mapped lighting remains free of triangle faceting, a simultaneous zoomed view retains the detail required by its pixel tolerance, and physical heightfield collision queries stay identical to the exact source grid

### Requirement: Shading-normal specular anti-aliasing

Lit 3D surfaces SHALL filter specular microfacet roughness using rotation-invariant screen-space derivatives of the final shading normal in `highp`, expanding GGX roughness variance (`alpha^2`) bounded by a configurable maximum threshold so both curved geometry and high-frequency normal maps remain temporally stable without firefly shimmering. Quality tiers SHALL control activation and bounds.

#### Scenario: Normal-mapped metallic surface under camera orbit and roll

- **WHEN** a low-roughness normal-mapped sphere and receding tiled metallic floor orbit and roll 45 degrees under directional and environment lighting at medium and high quality
- **THEN** specular energy remains free of single-pixel shimmering spikes, rolling the camera 45 degrees produces consistent roughness expansion, and disabling specular anti-aliasing restores unfiltered baseline highlights

### Requirement: Horizon specular occlusion for normal-mapped lighting

Normal-mapped lit 3D surfaces illuminated by image-based environment lighting SHALL attenuate indirect specular reflections smoothly when the perturbed reflection vector dips below the geometric surface horizon, eliminating sub-horizon rim light leakage while leaving flat unperturbed surfaces unaffected.

#### Scenario: Grazing normal-mapped silhouette under bright environment

- **WHEN** a rough-to-glossy cylinder with a steep normal map is lit by a bright environment map at grazing view angles
- **THEN** texels whose perturbed reflection direction points below the geometric normal horizon attenuate smoothly toward zero indirect specular contribution, while texels facing into the upper hemisphere retain full environment reflection

### Requirement: Hashed alpha testing for spatial cutouts

`Surface3D.alphaMode` SHALL support `"hash"`, enabling order-independent, distance-stable spatial hashed alpha testing with depth writes across opaque rendering, shadow casting and displayed frame picking on both WebGL2 and WebGPU without requiring back-to-front polygon sorting.

#### Scenario: Intersecting foliage cards across distance and displayed picking

- **WHEN** intersecting semi-transparent cutout cards with `alphaMode: "hash"` are viewed from opposing camera angles, recede across multiple mip levels, cast directional shadows and receive a displayed-frame pick query
- **THEN** overlapping cards maintain stable visual density without popping or sorting flips, cast matching hashed shadows, and resolve picks strictly on surviving covered fragments with zero transparent sort splits

### Requirement: Spatial display-transfer debanding

Encoding linear 3D render targets into 8-bit display targets SHALL apply deterministic screen-space triangular-PDF debanding dither clamped to `[0, alpha]` so premultiplied alpha invariants hold and smooth sky, fog and lighting gradients avoid visible 8-bit banding. Diagnostic and exact-reference captures SHALL be able to disable debanding explicitly.

#### Scenario: Smooth fog and sky gradient on 8-bit output

- **WHEN** a 3D view with exponential height fog and a low-contrast sky gradient encodes into an 8-bit display target with debanding enabled and then with debanding disabled for reference comparison
- **THEN** enabled output keeps every premultiplied pixel within `0 <= rgb <= alpha` and eliminates stair-step banding across shallow gradients, while disabled output reproduces exact deterministic un-dithered values on both WebGL2 and WebGPU

### Requirement: Opt-In Screen-Space Contact Shadows

On `medium` and `high` quality tiers, the 3D renderer MUST support opt-in screen-space contact shadows that perform a bounded short-range raymarch in shared opaque prepass depth along the primary directional light vector, composing conservatively with directional shadow maps. The primary light MUST be selected by descending priority, then game before presentation and ascending entity ID. The renderer MUST preserve the ambient, other direct lights, emissive and unlit contributions.

#### Scenario: Grounded props and feet keep tight contact shadows despite shadow bias

- **WHEN** a camera enables contact shadows with `maxDistance` and `thickness` on a scene lit by a shadow-casting directional light
- **THEN** fine geometry touching opaque surfaces receives crisp local contact shadowing that eliminates shadow-map detachment without darkening distant unrelated geometry

#### Scenario: Contact shadows deactivate cleanly when no directional light or depth buffer is active

- **WHEN** a view lacks an active directional light, runs on `low` tier, or lacks a scene-input slot for a shared prepass
- **THEN** the renderer skips contact-shadow evaluation without allocating any targets for that effect

#### Scenario: One geometry prepass serves multiple readers

- **WHEN** a view requests contact shadows and GTAO, with or without reflections, transparency or MSAA
- **THEN** the renderer uses one single-sample surface with covered opaque depth, view-space normal, roughness, metalness and shadow-caster membership
- **AND** the renderer accounts for every attachment in its physical ledger and view cost, reuses the clean surface for same-frame screenshots and retires it when the view has no remaining reader

### Requirement: Hierarchical-Z Depth Pyramid and Roughness-Aware SSR

The renderer MUST support opt-in `ssr` settings per camera and named destination on `high` quality HDR views. It MUST build a conservative hierarchical Z (Hi-Z) pyramid from the same opaque depth used for contact shadows and GTAO. The bounded reflection pass MUST sample roughness-filtered linear opaque radiance and fade to the existing image-based lighting (IBL).

#### Scenario: Glossy floor reflects nearby opaque geometry and fades cleanly at screen edges

- **WHEN** a view enables Hi-Z SSR over a glossy low-roughness floor beneath colorful meshes
- **THEN** reflected rays intersect on-screen depth via the Hi-Z pyramid, sample roughness-matched mip levels of the opaque color pyramid, and attenuate smoothly toward the existing environment lighting near viewport borders and grazing angles

#### Scenario: High-roughness matte surfaces early-out of SSR tracing

- **WHEN** a pixel's surface roughness exceeds the configured `maxRoughness` threshold
- **THEN** the SSR pass skips ray traversal immediately and retains IBL-only specular lighting

#### Scenario: Transparent objects and empty transparent lists

- **WHEN** an admitted reflective view renders opaque geometry with or without transparent objects
- **THEN** it captures opaque color once, composites reflections before transparency, preserves depth and alpha and leaves sky, unlit and emissive receivers untouched
- **AND** rays leaving the view or failing thickness validation preserve the lit result

#### Scenario: Optional view inputs and ownership

- **WHEN** a view also requests contact shadows, GTAO or transparent scene inputs
- **THEN** all consumers share one input budget slot and at most one surface prepass, including on replay of an admitted display frame
- **AND** physical target accounting includes opaque mips, the depth hierarchy and half-resolution trace at the current pixel extent and releases them on disable, resize, retirement or device loss

#### Scenario: Unselected or unavailable reflections

- **WHEN** SSR is absent, the selector returns false, the tier lacks HDR or high quality, or the camera exceeds its scene-input budget
- **THEN** the view retains its normal lighting with zero SSR passes or targets
- **AND** web releases without an SSR configuration omit its shaders

### Requirement: Single-Frame Deterministic Post-Process Edge Anti-Aliasing

The renderer MUST support an opt-in, presentation-only `aa` policy on spatial views. It MAY be fixed or selected per camera and destination. A selector MUST return the same mode for preparation, display and capture of the same view state. Filters MUST use only the current view's display color after camera effects, before `afterPost` and screen UI.

#### Scenario: A single-sample view smooths edges identically across repeated captures

- **WHEN** a single-sample view selects `"auto"`
- **THEN** the renderer applies three-pass SMAA 1x on `medium` and `high`, and single-pass FXAA 3.11 on `low`
- **AND** repeated renders of the same state on the same device produce bit-identical output without temporal history

#### Scenario: A change in effective MSAA applies to the current frame

- **WHEN** a view selects `"auto"` and uses hardware MSAA
- **THEN** it skips the filter
- **AND** a destination reader that forces single sampling enables the filter immediately for that view and removing the reader restores the direct path on that frame
- **AND** selecting `"fxaa"` or `"smaa"` explicitly applies that filter regardless of sample count

#### Scenario: The web build and renderer omit unused filters

- **WHEN** a game uses only 2D rendering, omits `aa`, or sets it to `"off"`
- **THEN** the web release omits both filter implementations, shader sources and lookup tables, and the renderer allocates no AA programs, targets or tables
- **AND** a fixed FXAA configuration omits the SMAA shaders and lookup tables

#### Scenario: A named camera target is the only spatial output

- **WHEN** a 64 by 64 named camera target selects automatic AA at startup or after device recovery
- **THEN** preparation matches the target's output format and sample count, including a declared target that finishes loading before the first draw
- **AND** the first prepared frame runs the selected filter without synchronous filter pipeline creation

#### Scenario: A loading screen keeps drawing during asynchronous preparation

- **WHEN** the loading screen presents more than 60 frames during camera effect or spatial AA preparation
- **THEN** targets referenced by pending pipelines remain valid through compilation
- **AND** unrelated idle targets expire normally and each preparation releases its targets on completion, interruption or failure
- **AND** late compiler results from cancelled requests or lost devices cannot access released targets

#### Scenario: Independent camera outputs keep UI sharp

- **WHEN** a selector enables AA on a named spatial target or a single viewport
- **THEN** the filter samples only that view and leaves neighboring views, 2D cameras and screen UI sharp
- **AND** device recovery prepares the active filter for the replacement device before the first prepared frame

#### Scenario: View diagnostics include the active filter's intermediate targets

- **WHEN** a 129 by 97 view with no camera effects changes from disabled AA to SMAA 1x
- **THEN** its intermediate byte count increases by 125,130 bytes for display color, edges and weights
- **AND** each active graph attachment counts once per physical slot alongside the spatial attachments, even when post effects reuse a slot
- **AND** shared lookup textures, preparation targets and idle pool storage count only in device totals

#### Scenario: A prepared screen view can acquire a UI backdrop

- **WHEN** a registered UI backdrop becomes visible on a prepared spatial view with antialiasing enabled
- **THEN** the filter writes to the new scene target before the UI samples it
- **AND** the view uses prepared filter pipelines on the first frame with the backdrop

### Requirement: Physical Camera Optics in the Linear HDR Post Pipeline

The linear spatial post-processing chain MUST support opt-in presentation-only camera optics: log-luminance auto-exposure with bright/dark adaptation rates, depth-guided Bokeh Depth-of-Field with near/far separation, and 3D LUT color grading (`.cube` / `Data3DTexture`).

#### Scenario: Auto-exposure adapts smoothly across bright-to-dark luminance transitions

- **WHEN** a camera enables auto-exposure with `minEv`, `maxEv`, `speedUp`, and `speedDown` and moves from a bright exterior (`> 4.0` linear luminance) into a dim interior (`< 0.2`)
- **THEN** the log-luminance average drives view exposure smoothly within `[minEv, maxEv]` before tone mapping without altering simulation state

#### Scenario: Depth-guided Bokeh DoF blurs foreground and background without sharp-edge bleed

- **WHEN** a camera enables Bokeh Depth-of-Field with `focusDistance`, `aperture`, and `maxBlurRadius`
- **THEN** out-of-focus background objects blur proportionally to Circle of Confusion without leaking across in-focus foreground silhouettes, while out-of-focus foreground spreads softly over sharper backgrounds

#### Scenario: 3D LUT color grading applies trilinear color transforms deterministically

- **WHEN** a view attaches a validated 3D color-grading LUT asset (`16^3` to `32^3`) with intensity in `[0, 1]`
- **THEN** both WebGL2 (`sampler3D`) and WebGPU (`Lut3DNode`) apply identical half-texel-aligned trilinear LUT lookup after tone mapping

### Requirement: Spatial mipmapping and hardware anisotropic filtering

Static linear-filtered 3D surfaces and default glTF samplers SHALL generate or consume mipmaps. Explicit glTF filters SHALL be preserved. Live render targets and dynamic canvases SHALL default to one level and generate mips for non-default linear sampling. Only linear magnification, minification and mip interpolation together SHALL allow anisotropy above one on WebGL2 and WebGPU.

#### Scenario: Grazing floor and voxel prop in one view

- **WHEN** a perspective camera views a receding linear-filtered terrain plane alongside a nearest-filtered voxel model at high quality
- **THEN** the terrain plane samples with the tier-bounded hardware anisotropy and remains sharp at shallow grazing angles while the voxel model retains crisp texel edges with anisotropy disabled

#### Scenario: Shared model texture with distinct samplers

- **WHEN** two glTF materials share one image with one using linear mipmap filtering and another using nearest filtering on WebGL2 and WebGPU
- **THEN** only the linear trilinear binding enables anisotropy above one, both backends agree within tolerance, and zero graphics validation errors occur

#### Scenario: A live target returns to default sampling

- **WHEN** a linear camera target loses its last transformed reader and the default binding remains active
- **THEN** the renderer retires the optional mip chain and keeps the single-level conversion

### Requirement: Spatial sampler limits and storage

The renderer SHALL cap anisotropy by the device and active tier (low 1, medium 4, high 8). `Surface3D.anisotropy` SHALL accept integers from 0 to 16. Zero selects the tier default and a positive value caps the request. WebGL2 without the extension SHALL use one. WebGPU SHALL allow the driver to clamp requests further. Compatible sampler views SHALL share physical storage.

#### Scenario: Material migration and live quality changes

- **WHEN** an older surface with no anisotropy field migrates to version 3 and a second material caps the same image at two
- **THEN** the first follows quality changes, the second respects its ceiling, and compatible image regions share one charged mip chain across distinct wrapping, UV transforms and limits

#### Scenario: Frozen coverage outlives its producer

- **WHEN** a retained selection reads an old transformed sampler while its source or filter changes
- **THEN** the old conversion remains available and counted once until its last reader releases it, and idle transformed-only views release their storage

#### Scenario: A frozen masked model survives a quality change

- **WHEN** a frozen target and a live view display a masked glTF model and the quality tier changes
- **THEN** live materials and their `SurfaceOverride3D` clones use the new tier, frozen picks retain the original image and sampler, and both share the same physical mip chain until their readers release it

### Requirement: Independent detail texture binding

A managed spatial writer SHALL accept an optional `detail` texture handle. A shader reading it SHALL require a valid handle before publishing its first sample. It SHALL repeat on both axes, use the individual source's mip and filter policy and respect the surface anisotropy limit. The renderer SHALL track both inputs for target ordering, visibility, conversion storage and release.

#### Scenario: Independent map and detail updates

- **WHEN** a writer commits both images, later changes only one and then attempts to replace a required image with zero
- **THEN** the first change retains the other image, the invalid update preserves the complete previous sample, and a time-only commit preserves both images

#### Scenario: Bound detail lifetime and feedback

- **WHEN** a surface reads one image through clamped map and repeated detail views
- **THEN** the views share compatible physical storage, an unavailable image suppresses the draw, the detail-only view retires after its last use and a read of a writing or later target identifies the offending shader and input

### Requirement: Perspective sky filtering

Perspective views SHALL select the visible sky's linear mip level from its equirectangular resolution and projection in physical pixels. Longitude SHALL wrap continuously and latitude SHALL clamp at the poles.

#### Scenario: Small perspective view minifies the sky

- **WHEN** a perspective view minifies the sky image
- **THEN** the sky and WebGL2 horizon blend sample the same panorama level across the longitude seam, magnified and orthographic views use level zero, and lighting retains its own roughness selection

### Requirement: Native GPU compressed textures in spatial scenes

When a graphics device supports ASTC and a standalone 3D texture or 3D model image ships a pre-baked multi-mip ASTC variant, the renderer SHALL upload the compressed mip chain directly to the GPU without decoding it into an uncompressed RGBA render target. Devices lacking ASTC support SHALL load the declared uncompressed fallback transparently.

#### Scenario: Direct compressed upload on ASTC-capable hosts

- **WHEN** a 3D surface and a glTF model reference assets with pre-baked multi-mip ASTC variants on an ASTC-capable device
- **THEN** both upload compressed mip levels directly, GPU texture memory metrics report compressed mip-chain bytes rather than RGBA8 bytes, and disabling ASTC capability falls back to the uncompressed image with matching visual orientation and color space

### Requirement: Mipmap- and anisotropy-aware block-edge deblocking

Spatial surfaces using large-block ASTC textures (`6x6` through `12x12`) SHALL support opt-in GPU block-edge deblocking across both trilinear-only and hardware anisotropic modes. The filter SHALL use `highp` 2×2 UV Jacobian singular values, exact NPOT mip dimensions, explicit-gradient neighbor taps and interior early-out skipping, and SHALL bypass fallback images, numeric data maps and single-block coarse mips.

#### Scenario: Synthetic per-mip checkerboard under trilinear and grazing anisotropic views

- **WHEN** a non-power-of-two multi-mip surface carries a synthetic `12x12` block-aligned checkerboard in every mip level and is rendered face-on through trilinear transitions, at an 8:1 grazing angle with 8x anisotropy, and rotated 45 degrees diagonally
- **THEN** block interiors show near-zero change between deblocking on and off, while block seams at every sampled mip level show aligned smoothing with zero derivative spikes across mip transitions on both WebGL2 and WebGPU

#### Scenario: Uncompressed fallback and data-map guard

- **WHEN** a surface enables deblocking on a texture whose host falls back to PNG, or on a normal or metallic-roughness map, or on a low quality tier with deblocking disabled
- **THEN** the deblocking filter is bypassed and sampling incurs zero extra neighbor fetches

### Requirement: Observable lifetime of managed shader inputs

A spatial surface or post-processing writer SHALL expose a read-only `isCurrent()` query for its ownership of the target. This query SHALL reflect the same lifetime check as a write. Invalidated writers SHALL still reject writes.

#### Scenario: Rebind a surface after a context loss or timeline replacement

- **WHEN** the rendering device or the owning timeline changes, the component is removed, or a newer writer takes its place
- **THEN** the old writer reports false and the new writer can publish its current inputs without interference from releasing the old one

#### Scenario: Reject an invalid value while retaining ownership

- **WHEN** a writer receives invalid input for one sample
- **THEN** the last valid sample is retained and the writer still reports true until released or invalidated

### Requirement: Deblocking diagnostic inspection and difference visualization

The spatial renderer SHALL expose a presentation-only diagnostic mode for deblocking verification that supports toggling deblocking on or off, split-screen comparison, and amplified absolute-difference output (`abs(on - off) * gain`, defaulting to `8`) without mutating simulation state.

#### Scenario: Visualize active block-edge filter footprint

- **WHEN** diagnostic inspection renders a `12x12` synthetic checkerboard texture in amplified difference mode with gain `8`
- **THEN** interior block pixels render black, active block-boundary pixels highlight the exact mip-level block lattice, and toggling deblocking off reduces the difference image to zero without changing simulation hashes

### Requirement: Real-Time 3D Render Debug Visualization Modes

The 3D renderer MUST support opt-in per-view diagnostic visualization modes (`"none"`, `"albedo"`, `"normal"`, `"roughness"`, `"metalness"`, `"linearDepth"`, `"shadowCascades"`, `"lightClusters"`, `"overdraw"`, `"mipDensity"`, `"aoBentNormal"`, `"ssil"`, `"ssr"`, `"wireframe"`) across WebGL2 and WebGPU, stripping unused debug shaders from production builds when disabled.

#### Scenario: Shadow cascade and light-cluster heatmaps visualize live spatial partitioning

- **WHEN** a developer switches a camera view to `"shadowCascades"` or `"lightClusters"` debug mode
- **THEN** the viewport overlays false-color cascade split bands or per-cluster active local light density heatmaps matching the live shadow and cluster assignments

#### Scenario: Overdraw and mip-texel density overlays reveal fill-rate and texture-resolution waste

- **WHEN** a view selects `"overdraw"` or `"mipDensity"` debug mode
- **THEN** `"overdraw"` accumulates additive per-pixel shaded-fragment counts into a readable heatmap and `"mipDensity"` colors surfaces by computed hardware mip level relative to texel density

#### Scenario: Debug mode `"none"` incurs zero runtime shader or target overhead

- **WHEN** debug visualization mode is `"none"`
- **THEN** the renderer executes the unmodified production render graph with zero extra debug passes or render-target allocations

### Requirement: Complete 3D Memory and Sampler Telemetry in measureScene

`measureScene` (`packages/backends/render-pixi/src/three/measure.ts`) MUST account for all active 3D GPU allocations — including single 2D shadow atlases, local spot/point shadow maps, `BatchedMesh` pools, Hi-Z/SSR/SSIL/WBOIT targets, reflection probes, and peak fragment texture-unit bindings per view.

#### Scenario: Scene measurement reports complete shadow atlas and BatchedMesh bytes

- **WHEN** diagnostics run on a view containing a 2D shadow atlas, `BatchedMesh` groups, and local reflection probes
- **THEN** `measureScene` includes all atlas, batch, and probe GPU byte sizes plus peak sampler count against `gpuCaps.maxTextureImageUnits`

### Requirement: Multi-Layer Height-Blended Terrain Splatting and Triplanar Cliffs

`@takten/graphics3d` MUST provide `TerrainSurface3D` supporting 4 to 8 PBR terrain layers driven by splat weight maps, height-map-modulated sharp crevice transitions, and automatic slope-triggered triplanar projection so steep cliffs never stretch UVs.

#### Scenario: Grass and cobblestone layers blend crisply along height crevices

- **WHEN** a `Terrain3D` entity binds `TerrainSurface3D` with grass and cobblestone layers using height-weighted blending
- **THEN** grass fills recessed mortar gaps while raised stone faces remain sharp rather than washing into a soft alpha gradient

#### Scenario: Steep terrain cliff switches smoothly to triplanar projection

- **WHEN** terrain surface normal slope exceeds the configured `triplanarSlopeThreshold`
- **THEN** world-space triplanar blending replaces planar XZ UVs smoothly without visible horizontal stretching or world-normal inversion

### Requirement: Stochastic Hex-Tiling Anti-Repetition and Micro-Detail Maps

`Surface3D` and `TerrainSurface3D` MUST support opt-in 3-tap hexagonal stochastic tiling (`hexTiling: bool`, `hexScale`, `hexContrast`) and distance-faded micro-detail albedo/normal maps to eliminate visible texture grid repetition across large surfaces.

#### Scenario: Expansive ground plane removes macro tiling artifacts with continuous mipmaps

- **WHEN** a repeating ground texture enables `hexTiling` on a large plane viewed at a grazing angle
- **THEN** hexagonal cell randomization breaks grid periodicity while preserving crisp mipmap selection via explicit UV gradients and rotated normal-map shading

### Requirement: Parallax Occlusion Mapping with Optional Self-Shadowing

`Surface3D` MUST support opt-in Parallax Occlusion Mapping (`heightMap`, `parallaxScale`, `parallaxSteps`, `parallaxSelfShadow`) on `medium` and `high` quality tiers, degrading cleanly to normal mapping on `low` tier.

#### Scenario: Cobblestone wall exhibits view-dependent depth parallax and self-shadowing

- **WHEN** a surface binds a linear height map with `parallaxScale > 0` on `high` tier
- **THEN** the fragment shader displaces albedo, normal, roughness, and AO UVs along the tangent view ray with binary hit refinement and optional directional self-shadowing

### Requirement: Deterministic Instanced Foliage with GPU Wind and Actor Bending

`@takten/procgen` SHALL provide seeded `scatterSurface` placements. `@takten/graphics3d` SHALL animate `Foliage3D` model slots using the shared weather `WindField3D` and bend them away from displayed `FoliageBender3D` actors. The same presentation sample SHALL drive every occurrence of a species without advancing simulation state.

#### Scenario: Identical seed and heightfield yield bit-identical foliage placements

- **WHEN** two runs build an instanced vegetation patch from the same seed, density, slope/altitude mask, and `Terrain3D` heightfield
- **THEN** every instance transform and scale is bit-identical across runs and each compatible mesh and material batch uses one instanced draw per pass

#### Scenario: A distant grass patch recedes

- **WHEN** a short grass batch has an authored fade interval and the active camera moves from its start to its end
- **THEN** the grass tips recede continuously toward the ground, including in still air, while their roots stay in place

#### Scenario: Moving character bends nearby grass cleanly and recovers after passing

- **WHEN** an entity tagged as a foliage bender walks through a `Foliage3D` grass field
- **THEN** blades within the actor's radius tilt radially outward via the rolling world-space bend map and relax smoothly back upright after the actor moves on

### Requirement: Continuous terrain paint and landscape detail

A terrain material SHALL preserve authored paint and blend soil, stone and vegetation by altitude, inclination and local relief. Scattering SHALL use an explicit seed, a density mask and the exact support surface. Both authored and scattered plants SHALL participate in instance rendering and distance-based detail selection.

#### Scenario: Split a hillside into chunks

- **WHEN** the same hillside is populated as a single rectangle and as adjoining rectangles in reverse order
- **THEN** each accepted point has the same transform, elevation and species in both results, with no duplicates at shared edges
- **AND** removing density in one patch leaves surviving plants in place

#### Scenario: Paint and change detail

- **WHEN** a brush modifies the ground and the view switches between geometric levels
- **THEN** the painted tint remains visible and surface features stay anchored in local metres
- **AND** a zero weight mask has a defined base material and finite lighting

### Requirement: View-specific continuous rigid model levels

A positive `VisibilityRange3D.transition` SHALL request exact detail before the hard error or distance boundary. The renderer SHALL render a full base during loading and complementary coverage while both levels are active. A zero band SHALL retain discrete selection and its hysteresis.

#### Scenario: Zoom and return

- **WHEN** an orthographic view crosses the transition twice and another view continues to show the same model close up
- **THEN** the first view shows the same coverage for the same projected error in either direction, and the second retains its own level
- **AND** transparent parts draw once, displayed picks identify the original entity and a missing fine asset never leaves holes

### Requirement: Authored roots in merged vegetation

A primitive MAY carry `_TAKTEN_FOLIAGE`, one non-normalized FLOAT SCALAR per vertex. Each value SHALL be a finite, nonnegative height above that plant's root in local metres. Zero SHALL pin the vertex. Without the attribute, use local Y relative to `Foliage3D.rootY`. Import, generated levels and native packing SHALL preserve the heights independently of UV and color.

#### Scenario: Two plants share a draw on a hillside

- **WHEN** a merged mesh contains plants with distinct ground heights, a rigid prop and a painted cutout
- **THEN** both feet and the prop stay fixed while the two tips move according to their own authored heights and the cutout retains its original shape
- **AND** geometry without this attribute pays no extra vertex storage

#### Scenario: Invalid root stream

- **WHEN** a height stream contains a negative or non-finite value, a different count or an invalid type
- **THEN** import rejects the candidate with its primitive and attribute location before publication

### Requirement: Planar Reflection Cameras with Oblique Near-Plane Clipping

`@takten/graphics3d` MUST provide a `PlanarReflection3D` component that renders a mirrored virtual view using an oblique near-plane projection aligned to the reflector plane (eliminating behind-plane geometry in hardware) into a pooled target tracked by `PhysicalResourceLedger`, preventing recursive self-reflection.

#### Scenario: Mirror or calm water reflects overhead scene without behind-plane artifacts

- **WHEN** an entity with `PlanarReflection3D` lies between a ceiling light above and submerged geometry below
- **THEN** the planar reflection target captures the mirrored ceiling light cleanly while hardware oblique near-plane clipping discards all geometry below the reflector plane under both standard-Z and reversed-Z

#### Scenario: Two facing mirrors never trigger infinite reflection recursion

- **WHEN** two `PlanarReflection3D` mirrors face each other in the same view
- **THEN** each planar reflection pass masks out planar reflector receivers (falling back cleanly to IBL inside secondary reflections) and respects the per-view planar reflection budget

### Requirement: Physical Water3D Pipeline with Gerstner Waves, Refraction, Caustics, and Foam

`@takten/graphics3d` MUST provide a `Water3D` component delivering deterministic Gerstner wave displacement, depth-based Beer-Lambert absorption, foreground-rejected screen-space refraction, depth-reconstructed underwater caustics, Fresnel reflections, and depth-gap shoreline foam across WebGL2 and WebGPU.

#### Scenario: Foreground character standing in front of water does not smear into refraction

- **WHEN** an opaque character stands between the camera and a refracting `Water3D` surface
- **THEN** refracted UV offsets whose sampled opaque depth is closer to the camera than the water fragment fall back to the unperturbed water pixel depth so the character never bleeds into the water interior

#### Scenario: Shallow water shows clear seabed caustics and shoreline foam while deep water absorbs light

- **WHEN** a sloped seabed descends beneath a `Water3D` plane
- **THEN** shallow depths reveal Beer-Lambert-tinted seabed pixels with animated caustics and shoreline contact foam while deeper water transitions smoothly to deep absorption color and Fresnel sky/planar reflections

#### Scenario: Deterministic Gerstner evaluation aligns GPU waves with CPU queries

- **WHEN** gameplay queries water surface height at `(x, z, t)` via the shared `@takten/math` Gerstner evaluator
- **THEN** the returned elevation matches the rendered `Water3D` vertex displacement within float32 tolerance across runs

### Requirement: Interactive World-Space Water Ripples

`Water3D` MUST support an optional camera-centered 2D wave-equation ripple heightfield driven by moving `WaterDisturber3D` entities that perturbs water normals and crest foam around wakes and splashes.

#### Scenario: Moving boat or actor leaves expanding wake ripples on water

- **WHEN** a `WaterDisturber3D` entity moves across a `Water3D` surface on `medium` or `high` tier
- **THEN** concentric wake ripples propagate across the ripple target, perturb specular reflection normals smoothly, and damp back to calm water after the disturber exits

### Requirement: Two-Phase Zero-Popping Hi-Z Occlusion Culling on WebGPU

On WebGPU views with occlusion culling enabled, the 3D renderer MUST execute a two-phase Hi-Z GPU occlusion pass using `drawIndexedIndirect`: Phase 1 renders previously visible opaque batches and builds the current-frame Hi-Z pyramid, and Phase 2 tests remaining in-frustum AABBs against the fresh Hi-Z pyramid and draws newly revealed geometry in the same frame.

#### Scenario: Occluded buildings behind a hill are skipped without CPU readback stalls

- **WHEN** 500 static props sit completely behind an opaque ridge in a WebGPU view with Hi-Z occlusion culling enabled
- **THEN** Phase 1 and Phase 2 compute culling skip occluded AABBs entirely on the GPU without calling `mapAsync`, while reporting occluded batch counts in frame diagnostics

#### Scenario: Instant camera cut reveals hidden objects with zero 1-frame popping

- **WHEN** the camera teleports or cuts instantly behind a wall that occluded geometry on the previous frame
- **THEN** Phase 2 evaluates all previously hidden in-frustum objects against the current frame's Hi-Z pyramid and renders every newly visible mesh on the exact cut frame

### Requirement: Zero-Stall Conservative Occlusion Culling on WebGL2

On WebGL2 views with occlusion culling enabled, the renderer MUST cull occluded large chunks and static volumes conservatively without blocking the main thread on GPU query readbacks, automatically bypassing stale occlusion tests across camera cuts or rapid teleports.

#### Scenario: WebGL2 never stalls waiting for synchronous occlusion query results

- **WHEN** a WebGL2 view enables occlusion culling on dense static geometry
- **THEN** occlusion visibility uses either coarse software Hi-Z evaluation of major occluders or strictly non-blocking asynchronous query availability checks, never blocking on pending results

### Requirement: Shadow-Caster Receiver-Intersection Culling

Before rasterizing directional or local shadow maps, the renderer MUST cull shadow casters whose bounding volumes lie outside the intersection of the light frustum and the visible camera receiver volume extruded toward the light.

#### Scenario: Behind-camera casters unable to cast shadows into the viewport are skipped

- **WHEN** a directional shadow caster stands outside the camera view such that its projected shadow falls completely behind the camera frustum
- **THEN** the shadow pass excludes that caster while retaining off-screen casters positioned between the sun and visible receivers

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

### Requirement: Depth-Normal Ink Edges

A view SHALL support optional stylized ink edges along depth and normal discontinuities.

#### Scenario: A hard crease crosses a smooth floor

- **WHEN** a view enables ink edges around a hard crease on an otherwise smooth surface
- **THEN** the crease receives an ink edge and the continuous floor keeps its shading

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

### Requirement: Sample painted terrain density for display scatter

An authored terrain MAY carry a single normalized density value per terrain vertex. Its density sampler SHALL interpolate on the same full-resolution triangles as height, with zero density outside the terrain or where the optional mask is absent. Using the mask for presentation SHALL preserve height queries, tint, simulation inputs and replay compatibility.

#### Scenario: Thin one side of a path

- **WHEN** a project uses the mask to scatter the same seed and spacing before and after lowering density in part of a slope
- **THEN** surviving candidates keep their positions, rotations and scales, and candidates outside triangles touched by changed samples keep their previous acceptance
- **AND** switching display detail or generating adjacent tiles separately produces the same set of poses as a single full-resolution query

#### Scenario: Load and inspect a mask

- **WHEN** an existing terrain has no mask and a project already supplies its own scatter rule
- **THEN** painting is available from an empty mask and the existing rule still controls placement until the project chooses the mask
- **AND** a malformed mask reports the terrain file and invalid count or sample at import

### Requirement: Per-Submesh Rigid Instancing for Multipart Models

The 3D instancing pipeline MUST decompose rigid (unposed or rest-posed) multipart `Model3D` instances into per-primitive world-baked submissions grouped by compatible geometry, material, layer, shadow, and cutaway state instead of falling back to individual draws.

#### Scenario: Identical multi-material models collapse into one instanced draw per submesh

- **WHEN** a scene places 100 unposed copies of a 3-part rigid GLB model with distinct transforms
- **THEN** the renderer emits 3 `InstancedMesh` draws (one per unique submesh) instead of 300 separate draws, preserving exact child transforms, `SurfaceOverride3D`, shadows, and GPU pick identity

#### Scenario: Animated or sheared multipart hierarchies fall back cleanly per affected part

- **WHEN** one instance of a multipart model has active node animation or shear transform
- **THEN** only incompatible parts fall back to individual submission while unaffected rigid instances remain batched

#### Scenario: A cutaway group applies only to its own view

- **WHEN** otherwise compatible non-casting ranged placements in different cutaway groups appear in a clear view and a focused view on a layer outside all visible decal receiver masks
- **THEN** the clear view shall batch those placements together and the focused view shall preserve the marked opening, independent of view order
- **AND** held picks shall retain the displayed opening and owner, while shadow coverage and interior visibility continue to respect their authored groups

#### Scenario: Decal receivers retain independent projection bounds

- **WHEN** a visible projector targets a layer containing ranged placements in different inactive cutaway groups
- **THEN** each group shall retain its own receiver bounds, normal-map requirements and sampler budget even when the placements otherwise qualify for the same batch

### Requirement: Heterogeneous Multi-Geometry Batching via BatchedMesh

The 3D renderer MUST support grouping static opaque drawables that share a compatible material and vertex attribute layout across distinct geometries into Three.js `BatchedMesh` containers with per-object frustum culling, physical ledger accounting, and `BatchStats` diagnostics.

#### Scenario: Distinct static props sharing one material draw in a single BatchedMesh

- **WHEN** a view renders multiple distinct static geometries (such as modular tiles or `.voxel` parts sharing an atlas material) eligible for `BatchedMesh` batching
- **THEN** the renderer packs their vertex/index buffers into a shared `BatchedMesh`, submits them in one multi-draw call, and culls off-screen instances individually

#### Scenario: Exceeding geometry or vertex pool capacity splits deterministically without losing draws

- **WHEN** the total vertex, index, or instance count exceeds a single `BatchedMesh` pool limit
- **THEN** the batcher opens an overflow `BatchedMesh` deterministically and reports accurate instance, draw, reallocation, and upload metrics in `BatchStats`

### Requirement: Instanced Skinned Crowds via Shared Bone-Palette Texture

The 3D renderer MUST batch compatible `SkinnedMesh` actors sharing geometry, material, and joint count into a single instanced draw reading per-instance skinning matrices from a shared bone-palette texture, with optional offline Vertex Animation Texture (VAT) playback for distant crowds.

#### Scenario: Animated character crowd collapses into one instanced skinned draw

- **WHEN** 32 animated `SkinnedMesh` entities share the same model geometry, material, and skeleton joint count
- **THEN** the renderer packs all 32 live joint palettes into rows of a shared float bone-palette texture and renders the crowd in one instanced draw call across color, shadow, and pick passes

#### Scenario: Actors exceeding maximum bone-palette texture height split cleanly across batches

- **WHEN** the active skinned crowd count exceeds the device's `maxTextureSize` row capacity
- **THEN** the renderer splits the crowd deterministically across multiple instanced batches without corrupting bone rows

### Requirement: Tight Bone-Envelope and Morph-Delta Frustum Bounds

The 3D renderer MUST compute conservative bind-space per-joint bounding spheres and maximum morph displacement bounds at model load time and update live world-space bounding spheres per frame for `SkinnedMesh` and morph-target meshes instead of disabling `frustumCulled` unconditionally.

#### Scenario: Off-screen animated character is frustum-culled accurately

- **WHEN** a `SkinnedMesh` character walks completely outside the camera frustum
- **THEN** its bone-envelope bounding sphere fails the frustum test and the renderer skips submitting it to the main color pass

#### Scenario: Character with extended limbs near frustum edge does not pop out

- **WHEN** a `SkinnedMesh` root pivot lies just outside the frustum while an animated arm or weapon extends inside the viewport
- **THEN** the union of live bone-envelope spheres intersects the frustum and keeps the mesh visible without popping

### Requirement: View-specific geometric detail with stable instance identity

Each view SHALL choose the coarsest eligible authored mesh by physical screen error and distance with hysteresis. It SHALL report requested and displayed levels and any fallback. Only compatible occurrences at the selected level SHALL share a submission. Displayed picks SHALL use that picture's geometry, coverage and occurrence identity. Authors SHALL retain access to exact source geometry.

#### Scenario: Cross either detail threshold

- **WHEN** a perspective view retreats and approaches, then an orthographic view changes span at fixed distance, with samples oscillating inside the configured hysteresis band
- **THEN** either hard error or distance violation requests finer geometry, coarsening waits for both margins, oscillation causes no repeated switch and a change to physical pixel height affects error in the correct view alone

#### Scenario: Inspect two levels of the same occurrence

- **WHEN** a close view selects exact geometry while a distant view batches simplified copies with one incompatible slot override and a held target retains an earlier level
- **THEN** each view matches individual draws at its selected level, a pick through a silhouette difference follows the displayed mesh and both hits resolve the correct source occurrence
- **AND** exact inspection recovers the original surface, eligible copies take fewer submissions and a recycled entity cannot inherit a pending hit

#### Scenario: Maintain a placement across display passes

- **WHEN** a model survives startup, changes its range, layer, transform, attachment, surface or resource generation, and the World is restored or its slot reused
- **THEN** every camera sees the current occurrence with the same level, draw order, target dependencies and displayed picks as a fresh selection at the same sample
- **AND** an unchanged group retains its bounds while changed and removed members affect the next selection

#### Scenario: Edit placements sharing a model generation

- **WHEN** a pass fails while other members have pending column edits, then the selector is corrected and the shared model is replaced
- **THEN** the next successful pass uses every edited placement and the published generation, including occurrences that entered the view after the edit
- **AND** a layer with an offscreen edge shadow caster keeps its attachment layout as the camera moves

#### Scenario: Select different parts of a retained model

- **WHEN** cameras see different parts of repeated rigid models and a cutaway, projector, shadow pass or transform changes which parts can batch
- **THEN** each view sees the same ordered occurrences, instance transforms, fallback reasons and displayed picks as fresh selection, including offscreen parts needed by shadows
- **AND** a change to a cutaway field between views takes effect in the next selection, and an unchanged instance at the same batch offset requires no new upload

### Requirement: Continuous terrain across streamed levels

Terrain SHALL share the source height samples, axes, origin and triangle splits of the exact surface. Adjacent levels SHALL preserve continuous positions and normals at shared boundaries, including corners and delayed transitions. Authors SHALL be able to blend repeatable surface layers by normalized weights with a defined zero-weight choice.

#### Scenario: Sample a rectangular heightfield

- **WHEN** exact terrain with unequal row and column counts, an asymmetric slope and a nonplanar cell is compared with physical probes at vertices, interiors, diagonals and chunk boundaries
- **THEN** heights agree within one millimeter, orientation matches and the same visual surface also renders without a physics provider

#### Scenario: Hold back one neighbor

- **WHEN** four chunks meet, one level is delayed and another changes twice while the camera crosses their shared edge
- **THEN** color, depth, picks and shadows show continuous coverage with matching boundary shading on every refresh, and all-zero material weights select the first layer

### Requirement: Conservative interior and opening visibility

Each view SHALL reject enclosed geometry and local lights only when their contribution is excluded for that view. Visibility SHALL traverse connected openings in both directions, preserve exterior views and account for multiple paths, moving boundaries and cutaways. Ambiguous coverage SHALL retain candidates. This culling SHALL have no effect on geometric visibility notifications or simulation queries.

#### Scenario: Look inward and outward through connected zones

- **WHEN** opposite cameras look through two aligned openings, one from outside and one from inside, then change order while an opening closes
- **THEN** the visible interior, the exterior beyond it and a light reaching through the opening match uncapped rendering in each direction, and the sealed zone contributes zero hidden color draws or isolated light work

#### Scenario: Expose a second path

- **WHEN** an opening crosses the near plane, a second opening reaches the same zone through a cycle and a cutaway exposes a part outside both projected openings
- **THEN** every exposed part remains visible and selectable once, including at the zone boundary, and exhausting the traversal allowance reports conservative fallback without losing visible pixels

#### Scenario: Compare a high view with a concurrent interior view

- **WHEN** one camera rises above verified opaque enclosures while a second remains inside, a refinement is delayed and the device is restored
- **THEN** the high view submits zero enclosed color instances and isolated interior lights, the interior view retains its visible content and exterior sightlines, and both match uncapped color, depth and picks at their displayed levels before and after recovery

### Requirement: Independent shadow reach and bounded lighting

Each view SHALL select shadow casters and shadow detail independently of color visibility. Offscreen casters reaching a visible receiver SHALL remain eligible. Shadows SHALL fade over the declared distance interval and cease beyond it. Directional shadows SHALL support stable texel alignment, bias, filtering and split coverage. Hemisphere and bounded local lighting SHALL respect layers, per-view limits and effect light costs.

#### Scenario: Keep a shadow from a hidden source

- **WHEN** an offscreen caster reaches a visible surface through an opening, a second caster exceeds its color cutoff and the view crosses the shadow fade interval
- **THEN** eligible shadows agree with an uncapped caster reference under the chosen shadow levels and cutaway policy, fade monotonically to zero and incur no caster submission beyond their last contribution
- **AND** a second camera with shadows disabled incurs zero shadow work and keeps its independent color selection

#### Scenario: Reject a group beyond both reaches

- **WHEN** shadows are enabled and a bounded group lies outside the color frustum or beyond all its color cutoffs
- **THEN** the view skips the group once every caster has reached its cutoff, preserves eligible offscreen casters including those with unlimited reach and keeps color at the exact color cutoff

#### Scenario: Stabilize directional coverage

- **WHEN** a camera moves within a light-space texel, crosses a cascade overlap and then reverses with a second view using different bias and filtering
- **THEN** the snapped center stays fixed within its quantization interval, overlap samples blend without uncovered receivers and each view matches its isolated shadow output

#### Scenario: Bound local lights deterministically

- **WHEN** fifty eligible local lights including effect lights compete for four slots, two contributions tie and view order reverses
- **THEN** each view selects the same four identities as in isolation, reports its omissions and preserves the independent ground and sky colors of hemisphere lighting

### Requirement: Atmospheric horizon and sky per spatial view

A camera SHALL independently select a display sky and lighting environment. Distance, height and combined fog SHALL attenuate surfaces at their own depths in linear light before post-processing. A selected horizon fade SHALL meet the sky at the effective far plane. Fog SHALL preserve coverage, held pictures and screen overlays.

#### Scenario: Compare horizon samples

- **WHEN** two views with distinct far planes look horizontally, upward and downward through translucent layers toward the sky, including zero height falloff and a moving fog start
- **THEN** samples stay finite and match the specified optical depths, each layer fades at its own distance, and the horizon converges to its configured sky without an exposed clip edge
- **AND** changing only the display sky preserves image-based lighting, transparent clear pixels stay transparent and the overlay retains its original color
