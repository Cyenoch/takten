# Spec Delta

## ADDED Requirements

### Requirement: Coherent spatial range at publication

Presentation code SHALL be able to change a spatial view's finite far plane and coordinate its fog interval and shadow reach with the same lens sample. Clipping, geometry selection, projection, bounded rays, depth reconstruction and displayed picks SHALL agree on the published range for that World, camera, seat and destination. Camera movement and range policy SHALL remain project choices.

#### Scenario: Interrupt a range transition

- **WHEN** a perspective camera blends between two far ranges, reverses midway and a second camera looks in the opposite direction
- **THEN** the new blend begins at the last displayed lens, each camera clips at its own sampled forward depth and fog and shadow reach use that same sample
- **AND** an off-axis ray ends on the displayed far plane, a point just beyond is clipped and a recorded ray replays without consulting the current camera

#### Scenario: Resize a held orthographic target

- **WHEN** the requested range and world resolution change while a named orthographic target holds a picture and a canvas view refreshes
- **THEN** the held target retains its projection, depth and picks until its next successful refresh, the canvas uses its own current values and resolution alone changes no logical ray
- **AND** a destination resize forces a coherent fresh sample and a failed refresh publishes no new range against old pixels

#### Scenario: Reject invalid view ranges

- **WHEN** a caller supplies a nonfinite far value, a far plane at or before near, a reversed fog interval or a negative shadow reach
- **THEN** the operation identifies the addressed camera and field and preserves the last valid range, picture and input mapping
