## ADDED Requirements

### Requirement: Short bursts cost what they show

A non-looping particle effect without an emission rate SHALL end once its last burst has fired and none of its particles, trails or follow-up effects remain, even before its duration. Presentation bursts without an emitter or outline that share layer, z-index, blend mode and texture SHALL be submitted as one draw element that keeps each burst's position, tint and alpha.

#### Scenario: Sparks end with their particles

- **GIVEN** a non-looping effect with one burst at its start, short-lived particles, and the default duration
- **WHEN** its particles have expired
- **THEN** the effect has ended and no longer appears among the particle views, while an effect with a later burst still waits for it.

#### Scenario: Many bursts of one recipe

- **GIVEN** several bursts of one recipe with different positions and tints, and bursts of other textures or z-indices
- **WHEN** the frame is drawn
- **THEN** the bursts of the same recipe, layer and z-index share one mesh with each particle at its own position and colour, and the others are drawn apart.
