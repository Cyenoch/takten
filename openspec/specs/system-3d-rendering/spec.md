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

Authors SHALL be able to use unlit and metallic-roughness surfaces, base color and texture, masked and blended alpha, normal and emissive maps, clearcoat, ambient, directional, point and spot lights, image-based lighting and directional shadows. Each camera SHALL select its environment, exposure and tone mapping. Layer and quality choices SHALL control lighting and shadows per view. Changes to one instance's material SHALL be local to that instance.

#### Scenario: Repeated model under moving lights

- **WHEN** two instances share a model, an author overrides one material slot and moves a light across them
- **THEN** only the selected instance changes material, lit faces respond to the light and an unlit reference retains its color

#### Scenario: Shadow budget and layer isolation

- **WHEN** a caster and receiver share a view with a shadow-casting light and a second view excludes the light
- **THEN** the first view shows the caster's shadow, the second receives neither its light nor its shadow and disabling shadows removes shadow work from both

#### Scenario: Environment and view exposure

- **WHEN** cameras with different exposures show a glossy coated object beside a matte object and the environment changes
- **THEN** highlights and reflections follow the new environment and each camera's exposure, while the HUD and unrelated cameras keep their own appearance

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

`Light3D.castShadow` SHALL be supported for `SpotLight` (and opt-in `PointLight` on high quality) under a quality-tiered active caster budget prioritized by `Light3D.priority`, frustum visibility and screen-space contribution. Exceeding the active caster cap SHALL disable shadows on lower-priority lights without dropping their direct illumination or corrupting other views.

#### Scenario: Prioritized interior spotlights under a caster budget

- **WHEN** six shadow-casting spotlights illuminate a scene on a quality tier allowing two local shadow casters, with two high-priority spotlights in front of the camera and one higher-intensity spotlight behind the camera
- **THEN** the two visible high-priority spotlights cast aligned shadows into the view, the remaining lights still contribute direct illumination without shadows, and shadow memory metrics charge only the admitted local maps

### Requirement: Frustum-culled local light admission

Before enforcing the per-view local light limit (`4 / 8 / 16` by quality tier), the renderer SHALL cull bounded `PointLight` spheres and `SpotLight` cones against the view frustum so lights outside the camera view cannot evict visible lights from the active light list.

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
