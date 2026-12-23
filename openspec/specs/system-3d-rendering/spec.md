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
