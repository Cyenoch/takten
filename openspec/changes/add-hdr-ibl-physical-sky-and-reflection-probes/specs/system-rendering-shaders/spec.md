## ADDED Requirements

### Requirement: High-Precision Atmospheric LUT Shaders Across Backends

Procedural physical sky and aerial-perspective shaders MUST declare `precision highp float;` on WebGL2 and produce consistent atmospheric transmittance, multi-scattering, sky-view, and froxel aerial-perspective results across WebGL2 and WebGPU.

#### Scenario: Non-linear sky-view parameterization avoids horizon banding

- **WHEN** the sky-view pass renders the horizon region at grazing elevation angles
- **THEN** the shader evaluates the non-linear latitude parameterization in `highp` floating point so horizon gradients remain free of precision stepping and `fp16` overflow

#### Scenario: Aerial perspective gracefully degrades when 3D float textures are unsupported

- **WHEN** a host lacks half-float 3D render targets for the aerial-perspective froxel LUT
- **THEN** the renderer falls back to analytical horizon height scattering evaluated from the transmittance LUT while preserving the sky-view backdrop

### Requirement: Numerically Guarded Parallax-Corrected Box Projection

Shaders evaluating box-projected `ReflectionProbe3D` reflections MUST execute ray-box intersection in `highp` and guard near-zero reflection direction components against division-by-zero, `+Inf`, and `NaN`.

#### Scenario: Axis-aligned reflection vector produces finite box intersection

- **WHEN** a glossy surface reflects a ray parallel to one or two local faces of a `ReflectionProbe3D` bounding box
- **THEN** the box-projection routine clamps reciprocal direction denominators with a finite epsilon and produces a valid, normalized cubemap lookup vector without `NaN` artifacts
