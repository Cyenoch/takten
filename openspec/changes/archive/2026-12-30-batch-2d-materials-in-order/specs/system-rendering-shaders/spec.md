# Spec Delta

## ADDED Requirements

### Requirement: Order-preserving mixed 2D batches

The renderer SHALL keep original draw order while batching eligible unshaded and parameterized sprites with compatible bindings. Diagnostics SHALL locate each split by view, sequence, resource, entity and reason, including an explicit reason for ineligible programs.

#### Scenario: Interleave one compatible treatment

- **WHEN** 500 of 4,000 moving sprites use the same compatible treatment every eighth slot at 1280 × 720 with 2,000 particles and bloom
- **THEN** on each backend the mixed frame uses at most 32 more draws than the contiguous control and preserves the ordered reference pixels

#### Scenario: Alternate two sources

- **WHEN** 2,000 shaded sprites alternate between two compatible resident textures with capacity for both
- **THEN** draws exceed the one-source control by at most eight, with no source swaps or leaked uniforms

#### Scenario: Cross a real barrier

- **WHEN** overlapping translucent actors cross in Y order around a clip, additive blend, destination read and independent shader
- **THEN** the ordered reference and batched frame agree at intersections and the frame report accounts for every additional split
