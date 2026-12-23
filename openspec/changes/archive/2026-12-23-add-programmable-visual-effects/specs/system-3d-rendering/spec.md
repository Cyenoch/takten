# Spec Delta

## ADDED Requirements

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
