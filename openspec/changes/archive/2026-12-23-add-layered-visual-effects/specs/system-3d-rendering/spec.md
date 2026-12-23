# Spec Delta

## ADDED Requirements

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
