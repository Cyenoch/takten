## ADDED Requirements

### Requirement: Stylized Ramp, Depth-Normal Ink, and Weather Modulation Shaders

Toon ramp evaluation, depth-normal edge detection, and weather wetness/snow shaders MUST execute in `precision highp float;` with identical linear-space lighting math across WebGL2 and WebGPU, guarding steep grazing normals against depth-edge false positives.

#### Scenario: Grazing floor surface does not turn solid black under depth-normal ink outlines

- **WHEN** a flat floor is viewed at an oblique angle with depth-normal stylized ink outlines enabled
- **THEN** grazing-angle depth threshold modulation prevents false depth-discontinuity lines across smooth floors while keeping object silhouettes crisp
