## ADDED Requirements

### Requirement: Standard-Z and Reversed-Z Oblique Clip Matrix Accuracy

The oblique near-plane clipping matrix builder for `PlanarReflection3D` MUST derive valid clip-space plane transformations for both WebGL2 standard-Z (`[-1, 1]`) and WebGPU/WebGL2 reversed-Z (`[1, 0]`) projections without inverting depth test order or clipping visible near-plane reflections.

#### Scenario: Reversed-Z planar reflection preserves crisp hardware clipping

- **WHEN** a `PlanarReflection3D` camera renders on a reversed-Z WebGPU or WebGL2 view
- **THEN** the oblique projection maps the reflection plane exactly to the near depth boundary (`z = 1.0` in reversed-Z) with finite non-singular matrix entries and zero depth-inversion glitches

### Requirement: High-Precision Water Optics, Caustics, and Ripple Simulation

Water fragment and ripple simulation shaders MUST declare `precision highp float;` on WebGL2, enforce CFL wave-equation stability bounds on ripple propagation, and guard refracted depth reconstruction against `NaN` on sky depth samples.

#### Scenario: Ripple wave-equation ping-pong never diverges or explodes numerically

- **WHEN** multiple `WaterDisturber3D` impulses overlap on a `Water3D` ripple target over 1000 frames
- **THEN** wave propagation enforces CFL stability clamping and damping so ripple heights remain strictly bounded and free of `NaN`/`Inf`
