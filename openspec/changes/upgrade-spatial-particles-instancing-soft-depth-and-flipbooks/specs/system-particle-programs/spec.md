## ADDED Requirements

### Requirement: Soft Particle, Flipbook, and Translucent Smoke Binding Contracts

`@takten/graphics3d` 3D particle output bindings MUST expose validated optional fields for `softDepthRange`, `billboardMode`, `stretchScale`, `minLength`, flipbook grid animation (`flipbookCols`, `flipbookRows`, `flipbookFrame`, `flipbookBlend`, `flowMap`, `flowStrength`), and translucent wrap-lit smoke parameters.

#### Scenario: Invalid flipbook grid or soft-depth parameters fail explicitly at bind time

- **WHEN** a particle binding specifies `flipbookCols < 1`, `flipbookRows < 1`, negative `softDepthRange`, or non-finite `stretchScale`
- **THEN** binding validation fails explicitly with the emitter identifier and invalid parameter name

#### Scenario: Existing bindings omitting new options retain identical default appearance

- **WHEN** an existing particle recipe omits `softDepthRange`, `flipbookCols`, and `billboardMode`
- **THEN** particles render with crisp depth testing, full `[0, 1]` UV coordinates, and standard camera-facing orientation
