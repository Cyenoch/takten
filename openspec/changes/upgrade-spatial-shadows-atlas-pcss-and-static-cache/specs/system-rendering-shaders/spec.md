## ADDED Requirements

### Requirement: High-Precision Receiver-Plane Depth Bias

Shadow-receiving fragment shaders MUST evaluate receiver-plane depth bias (`dZ/dU`, `dZ/dV`) in `precision highp float;` from light-space coordinate screen derivatives, clamping degenerate grazing Jacobians to prevent self-shadowing acne without introducing Peter Panning.

#### Scenario: Steep grazing receiver stays free of shadow acne and light detachment

- **WHEN** a shadow-receiving plane tilts to an 80-degree grazing angle relative to the light direction
- **THEN** receiver-plane depth bias offsets each PCF/PCSS tap along the receiver tangent plane with finite Jacobian clamping so neither striping acne nor detached contact seams appear

### Requirement: Guard-Band-Clamped Atlas PCSS Sampling Across Backends

PCSS blocker search and variable-radius PCF sampling MUST clamp all shadow UV offsets strictly inside the active atlas tile's `[uvMin, uvMax]` guard band across WebGL2 and WebGPU so wide penumbra kernels never bleed into adjacent shadow tiles.

#### Scenario: Maximum penumbra near tile edge never samples neighboring light shadow

- **WHEN** a receiver projects within 2 texels of a shadow atlas tile border under maximum PCSS penumbra radius
- **THEN** both blocker search and PCF filter taps clamp inside `[uvMin, uvMax]` and never read depth values belonging to an adjacent cascade or light tile
