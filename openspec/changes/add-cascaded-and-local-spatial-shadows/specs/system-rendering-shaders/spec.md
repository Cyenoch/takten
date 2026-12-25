# Spec Delta

## ADDED Requirements

### Requirement: Isolated per-material cascade shadow shading

Cascaded directional shadow lookup, texel-scaled normal-offset bias and cascade-border blending SHALL bind per material and per view without mutating shared global shader chunks, preserving full compatibility with `Atmosphere` shadow distance fade, `@spatial pbr` surface programs, multi-view rendering and device restoration on both WebGL2 and WebGPU.

#### Scenario: Two views with different cascade counts and atmosphere fade

- **WHEN** a main camera with three cascades and atmospheric shadow fade renders alongside a secondary overview camera with one cascade in the same frame on WebGL2 and WebGPU
- **THEN** each view evaluates its own cascade splits, texel-scaled normal bias and shadow fade cleanly, custom `@spatial pbr` surfaces receive matching cascaded shadows, and restoring a lost graphics device leaves no corrupted global shader templates
