# Spec Delta

## MODIFIED Requirements

### Requirement: Short bursts cost what they show

A non-looping particle effect without an emission rate SHALL end once its last burst has fired and none of its particles, trails or follow-up effects remain, even before its duration. Presentation bursts without an emitter or outline that share layer, z-index, blend mode, texture and compatible material bindings SHALL be submitted as one draw element that keeps each burst's position, tint and alpha.

#### Scenario: Sparks end with their particles

- **GIVEN** a non-looping effect with one burst at its start, short-lived particles, and the default duration
- **WHEN** its particles have expired
- **THEN** the effect has ended and no longer appears among the particle views, while an effect with a later burst still waits for it.

#### Scenario: Many bursts of one recipe

- **GIVEN** several bursts of one recipe with different positions and tints, and bursts of other textures or z-indices
- **WHEN** the frame is drawn
- **THEN** the bursts of the same recipe, layer and z-index share one mesh with each particle at its own position and colour, and the others are drawn apart.

#### Scenario: Material boundaries

- **WHEN** adjacent bursts share a compatible material with different per-particle colors, followed by an incompatible scene sampler and an intervening sprite
- **THEN** the compatible bursts retain their independent values in one draw element, the incompatible draw splits and the sprite keeps its authored order

## ADDED Requirements

### Requirement: Programmable effect materials

Authors SHALL be able to bind typed material graphs to sprites, particle quads, trails, beams, billboards, meshes and selected model slots. Graphs SHALL support texture and curve sampling, view angle, normals, math, masks, gradients, noise, UV flow, polar coordinates, dissolve, emissive color, alpha, refraction and depth fade. Inputs SHALL include time, attribute values and independent instance and event parameters.

#### Scenario: Isolate a shield's responses

- **WHEN** an author enables the rim, local distortion, moving caustics and trailing curtain separately and then together on one shield
- **THEN** each layer can be identified at its original phase, the rim follows view angle, distortion displaces the underlying pattern only inside its mask and fading restores that pattern without residual offsets

#### Scenario: Reuse a graph on moving output

- **WHEN** an energy graph drives a planar trail, a spatial ribbon and a meshed particle with different per-instance intensity and lifetime values
- **THEN** each fades from its own inputs, the texture follows its declared coordinates through atlas packing, and a binding missing a required surface attribute names the material and input

#### Scenario: Compare generated variants

- **WHEN** both graphics backends draw the same seeded material with large coordinates, translucent edges, a repeated map and a nearly grazing view
- **THEN** all samples are finite, color and premultiplied coverage meet declared tolerances and a failing generated expression identifies the project node or source line and backend

### Requirement: Shared view inputs for distortion and soft intersections

An effect requesting scene color or depth SHALL sample the completed input at a declared stage of its own view. Compatible consumers SHALL share the capture for that view, destination, stage and frame. Sampling SHALL respect viewport, scale, orientation, projection and visibility. A frame without such consumers SHALL incur no capture for them.

#### Scenario: Overlapping lenses

- **WHEN** ten overlapping lenses sample the same stage in a view with a moving checkerboard and a later HUD
- **THEN** diagnostics record at most one color capture at that stage, all ten use the same completed background, the HUD stays sharp and removing the lenses removes their capture cost even if ordinary sparks remain visible

#### Scenario: Resize an inset with soft particles

- **WHEN** a main camera and an inset have different near planes and resolutions, the inset is resized and a plume crosses solid geometry
- **THEN** the fade distance matches the declared world units in both views, distortion never samples outside its view and the first resized frame uses valid inputs

#### Scenario: A cyclic request

- **WHEN** a material requests a stage that would include its own write or depends on a later destination
- **THEN** preparation identifies the material, stage and dependency chain before any affected output becomes current

### Requirement: Shared particle output and measured cost

A single set of particle attributes SHALL drive multiple compatible visual outputs. Admission SHALL bound live particles, trails, lights, geometry, field storage and scene passes by quality and priority across ordinary and composed effects. Diagnostics SHALL distinguish live work, per-view submissions, estimates, measured timings and unavailable counters.

#### Scenario: Reduce quality under load

- **WHEN** a glowing particle stream drives quads, trails and lights in two views while impact bursts compete with ambient work
- **THEN** particle state is counted once, lighting and trail costs are reported separately, lower-priority births yield first within the shared limits and the inspector attributes each omission to its layer and limiting budget

#### Scenario: Check timing provenance

- **WHEN** a device lacks timing queries or a batch contains draws from several layers
- **THEN** the report distinguishes unavailable GPU time and shared batch cost from measured layer time, labels estimated screen coverage and reconciles draw counts with recorded backend submissions
