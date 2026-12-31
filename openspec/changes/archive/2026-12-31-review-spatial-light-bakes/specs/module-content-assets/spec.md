# Spec Delta

## ADDED Requirements

### Requirement: Bake lighting from resolved scene inputs

Authors SHALL be able to produce a directional shadow field or a diffuse probe field from explicit stationary inputs in one scene revision. The bake SHALL honor selected model scenes, placements, applicable surface settings and emitter transforms. A selected input the baker cannot represent SHALL be identified before publication.

#### Scenario: Two occurrences of one model

- **WHEN** two differently transformed instances share a model and one overrides a material, and the author selects both for a probe centered in a rotated room
- **THEN** the result matches an offline bake of both effective surfaces and lights in the volume's local frame, including the override
- **AND** changing only lamp intensity reuses the surface capture while updating the irradiance

#### Scenario: Check a directional field

- **WHEN** an author bakes a roof and a doorway for a directional light from a scene with unsaved placement changes
- **THEN** the shadow field uses those world placements and agrees with the selected light direction, texel size and height unit across the doorway
- **AND** repeating the bake after saving the same inputs yields equivalent field samples
