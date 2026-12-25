## ADDED Requirements

### Requirement: High-Precision Jump Flood Distance Transform Shaders

Jump Flood Algorithm (JFA) seed, flood, and outline-resolve shaders MUST declare `precision highp float;` on WebGL2, store exact sub-pixel seed coordinates in `RG16F` / `RGBA16F` targets without normalized-byte rounding drift, and clamp flood sampling strictly within viewport bounds.

#### Scenario: High-resolution viewport outlines keep sub-pixel smooth anti-aliasing

- **WHEN** a `1920 x 1080` or HiDPI viewport runs JFA passes for a `12`-pixel outline
- **THEN** float seed coordinates avoid 8-bit quantization stair-stepping and produce smooth 1-pixel antialiased outer falloff across both WebGL2 and WebGPU

### Requirement: Stylized Ramp, Depth-Normal Ink, and Weather Modulation Shaders

Toon ramp evaluation, depth-normal edge detection, and weather wetness/snow shaders MUST execute in `precision highp float;` with identical linear-space lighting math across WebGL2 and WebGPU, guarding steep grazing normals against depth-edge false positives.

#### Scenario: Grazing floor surface does not turn solid black under depth-normal ink outlines

- **WHEN** a flat floor is viewed at an oblique angle with depth-normal stylized ink outlines enabled
- **THEN** grazing-angle depth threshold modulation prevents false depth-discontinuity lines across smooth floors while keeping object silhouettes crisp
