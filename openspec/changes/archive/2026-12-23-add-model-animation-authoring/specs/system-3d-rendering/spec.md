# Spec Delta

## ADDED Requirements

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
