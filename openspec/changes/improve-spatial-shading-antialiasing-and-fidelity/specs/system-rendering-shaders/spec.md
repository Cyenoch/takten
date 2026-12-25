# Spec Delta

## ADDED Requirements

### Requirement: High-precision shading derivatives and premultiplied debanding parity

Shading-normal derivative variance filtering and display-transfer debanding SHALL execute in `highp` (`f32` in WGSL) on both WebGL2 and WebGPU, avoid `NaN` or `Inf` at grazing silhouettes and zero-alpha pixels, and enforce `rgb <= alpha` after dithering on translucent spatial targets. Managed `@spatial pbr` surface programs outputting `tangentNormal` SHALL participate in the same shading-normal specular anti-aliasing and horizon occlusion stages as built-in standard and physical materials.

#### Scenario: Managed PBR surface with procedural normal detail

- **WHEN** a `@spatial pbr` surface shader outputs high-frequency `tangentNormal` variation and low roughness on both WebGL2 and WebGPU, including mobile half-precision stress coordinates above 256 pixels
- **THEN** both backends produce finite pixels matching within declared tolerance, suppress sub-pixel specular flicker identically to built-in lit materials, and preserve premultiplied alpha bounds on transparent display targets
