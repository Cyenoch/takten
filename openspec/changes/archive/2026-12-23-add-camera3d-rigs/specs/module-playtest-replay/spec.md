## ADDED Requirements

### Requirement: Displayed rig samples and history

Projection, rays, picking and capture SHALL use the same published rig sample for the selected frame and destination. Preparation and inspection SHALL consume zero orbit input or transition time. Restore, seek, teleport, reparent discontinuity or replacement of a view SHALL discard stale motion and obstruction history.

#### Scenario: Preparation and a held texture

- **WHEN** a shot is prepared twice before drawing, its texture is held while the subject moves and a user picks the held image
- **THEN** the first draw consumes each control once, live projection and rays agree and the texture pick refers to its last published sample

#### Scenario: Orbit while a texture is held

- **WHEN** orbit deltas are queued while a texture is held and the World is restored, the subject is replaced or either transform snaps before redraw
- **THEN** the held image remains available, the next successful draw applies only deltas submitted for the new binding and timeline, and an uninterrupted hold retains all pending deltas

#### Scenario: Seek during recovery

- **WHEN** a camera is easing back from a door when the target teleports and playback restores an earlier state at the same tick
- **THEN** the next view uses the new sampled subject and committed scene immediately, and repeated paused inspection produces no extra motion

#### Scenario: Replay a shot-derived action

- **WHEN** a player aims through an offset split viewport during a blend and the recorded action runs headlessly
- **THEN** the validated world action executes once, without resampling the view, and the step hashes match the rendered run
