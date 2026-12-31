## ADDED Requirements

### Requirement: High-Precision Bitmask SSIL and Cross-Bilateral Denoising

Visibility-bitmask SSIL and bent-normal GTAO shaders MUST declare `precision highp float;` and `precision highp int;` on WebGL2, use exact 32-bit unsigned bitmask sector operations (`uint`), and weight cross-bilateral upsampling by both linear depth and normal similarity to eliminate light leaks across geometry edges.

#### Scenario: Bitmask shift operations stay free of undefined 32-bit shift overflow

- **WHEN** a horizon sector spans zero or all 32 bits of a hemisphere slice
- **THEN** sector bit-count and shift indices clamp strictly within `[0u, 31u]` so WebGL2 and WebGPU produce identical bitcounts with zero undefined shift behavior

### Requirement: Specular-Isolated Separable SSS Kernel

Separable screen-space SSS shaders MUST scatter only the diffuse irradiance buffer (adding specular radiance strictly after scattering) and attenuate kernel taps across depth discontinuities exceeding `subsurfaceRadius` so foreground skin never bleeds into distant background pixels.

#### Scenario: Depth jump at cheek silhouette prevents background color bleed

- **WHEN** the separable SSS filter steps across the silhouette edge between a lit cheek and a dark distant wall
- **THEN** depth-aware tap weights fall to zero across the discontinuity, preventing haloing or background color bleeding
