# Spatial material inputs

## ADDED Requirements

### Requirement: Signed scene depth and explicit unlit tint

An unlit spatial surface SHALL be able to sample opaque view depth at normalized top-left coordinates relative to the current fragment in world units. The current pixel's `depthGap` SHALL retain its nonnegative result. Reading `surfaceTint` SHALL give the surface control of linear RGB modulation while preserving host coverage and alpha handling.

#### Scenario: The neighboring opaque surface is closer

- **WHEN** the same shader samples a post in front of the current fragment and a bed behind it with perspective or orthographic projection
- **THEN** `sourceGap` reports a negative distance to the post and a positive distance to the bed in each projection
- **AND** the material declares the depth read independently of reading scene color

#### Scenario: A custom reflection is brighter than its base

- **WHEN** the surface combines its material and vertex RGB with incident light using `surfaceTint`
- **THEN** the renderer applies the shader's composed RGB once with the original material and vertex opacity
- **AND** the compiler rejects these unlit inputs on an opaque PBR surface
