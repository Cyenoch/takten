## ADDED Requirements

### Requirement: Soft-Particle Depth Fade with Standard-Z and Reversed-Z Parity

When `softDepthRange > 0`, 3D particle fragment shaders MUST read the single-pass opaque depth texture in `highp`, reconstruct linear view-space depth consistently across standard-Z and reversed-Z projections, and fade fragment coverage smoothly over `[0, softDepthRange]`.

#### Scenario: Smoke billboard intersecting a floor fades smoothly without hard clipping

- **WHEN** a billboard with `softDepthRange: 0.6` intersects an opaque floor plane
- **THEN** fragment alpha attenuates smoothly toward zero as linear depth gap approaches `0.0 m` and reaches full alpha beyond `0.6 m` on both WebGL2 and WebGPU

#### Scenario: Soft particles degrade cleanly when opaque depth capture is budget-skipped

- **WHEN** a view's opaque capture budget (`effectLimits[tier].scenePasses`) skips depth capture
- **THEN** soft particles render with standard depth testing without reading an unbound depth texture and record the skipped input in view diagnostics

#### Scenario: Ordinary particles and hidden soft particles incur no extra capture

- **WHEN** no visible output requests a positive soft-depth range and the view has no other opaque input consumer
- **THEN** the view renders with ordinary depth testing and retains no sampled opaque target

#### Scenario: Screenshots reuse the completed view input

- **WHEN** a screenshot repaints the same frame repeatedly, including after shader preparation
- **THEN** each camera uses its own completed opaque input or its original budget-skip decision
- **AND** a new frame, a replacement camera, a resized target or a new device cannot consume stale depth

#### Scenario: Editor helpers are excluded from screenshot inputs

- **WHEN** the displayed frame contains helper geometry in some views and the first screenshot removes it
- **THEN** only admitted opaque inputs drawn with helpers are redrawn to remove the helper color and depth
- **AND** subsequent screenshots reuse the cleaned inputs, preserving the frame's budget and any previous skips

### Requirement: Sub-UV Flipbook Cross-Fade and Flow-Map Blending

Standard 3D particle shaders MUST support dual-frame sub-UV flipbook sampling with fractional frame interpolation and optional motion-vector flow-map UV warping in `precision highp float;` across WebGL2 and WebGPU.

#### Scenario: Fractional flipbook cursor blends adjacent frames seamlessly without edge bleeding

- **WHEN** a particle samples fractional frame `3.4` on a `4x4` flipbook atlas with `flipbookBlend: true`
- **THEN** the shader clamps sub-tile UVs inside half-texel tile insets and blends frame `3` and frame `4` by `0.4` (warping both samples along flow vectors when `flowMap` is bound) with zero neighbor-tile bleeding

### Requirement: Translucent Wrap and Forward-Scattering Shading for Lit Particles

Lit 3D particle shaders MUST support an optional translucency/wrap factor that softens Lambertian self-shadowing and adds Henyey-Greenstein forward scattering from the primary directional light for volumetric-looking smoke and dust plumes.

#### Scenario: Back-lit smoke plume exhibits bright rim scattering without turning flat black

- **WHEN** a lit smoke billboard with positive wrap and forward-scatter strength sits between the camera and the primary directional light
- **THEN** the shaded smoke receives smooth wrap diffuse fill and directional forward-scatter brightening on both WebGL2 and WebGPU
