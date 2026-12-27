## ADDED Requirements

### Requirement: Soft Particle, Flipbook, and Translucent Smoke Binding Contracts

`@takten/graphics3d` 3D particle output bindings MUST expose validated optional fields for `softDepthRange`, `billboardMode`, `stretchScale`, `minLength`, flipbook grid animation (`flipbookCols`, `flipbookRows`, `flipbookFrame`, `flipbookBlend`, `flowMap`, `flowStrength`), and translucent wrap-lit smoke parameters.

#### Scenario: Invalid flipbook grid or soft-depth parameters fail explicitly at bind time

- **WHEN** a particle binding specifies `flipbookCols < 1`, `flipbookRows < 1`, negative `softDepthRange`, or non-finite `stretchScale`
- **THEN** binding validation fails explicitly with the emitter identifier and invalid parameter name

#### Scenario: Sheet dimensions are checked against the resolved texture

- **WHEN** a grid has a positive column or row count that does not evenly divide the corresponding texture dimension
- **THEN** preparing the visible output reports the emitter, the offending grid field and the resolved image size

#### Scenario: A local emitter reports world-space velocity

- **WHEN** a velocity-stretched binding samples a local emitter with a translated, rotated and scaled anchor
- **THEN** the displayed velocity includes the anchor's rotation and scale, excludes translation and preserves the local attribute

#### Scenario: Existing bindings omitting new options retain identical default appearance

- **WHEN** an existing particle recipe omits `softDepthRange`, `flipbookCols`, and `billboardMode`
- **THEN** particles render with crisp depth testing, full `[0, 1]` UV coordinates, and standard camera-facing orientation
