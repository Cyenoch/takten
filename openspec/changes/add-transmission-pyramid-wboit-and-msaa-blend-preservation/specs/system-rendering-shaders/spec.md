## ADDED Requirements

### Requirement: FP16-Safe WBOIT Accumulation and Resolve Equations

WBOIT fragment and resolve shaders MUST declare `precision highp float;` on WebGL2, clamp depth-alpha weights inside safe `RGBA16F` dynamic range, and divide accumulated color by clamped weight without `NaN` or `Inf` overflow.

#### Scenario: Extreme near and far depths stay finite in RGBA16F accumulation

- **WHEN** a WBOIT fragment renders at `0.05 m` or `500 m` camera distance with alpha near `0.0` or `1.0`
- **THEN** the depth-alpha weight is clamped within `[1e-2, 3e3]` in `highp` so neither the `RGBA16F` accumulation buffer nor the resolve division produces `NaN`, `+Inf`, or black pixels

#### Scenario: Revealage target composites accurately with premultiplied linear output

- **WHEN** the WBOIT resolve pass composites `accum` and `revealage` over the linear opaque buffer
- **THEN** pixels with `revealage == 1.0` leave the opaque background untouched and pixels with layered translucency preserve premultiplied linear alpha invariance

### Requirement: Energy-Conserving Opaque Mip Pyramid and Shader Access

The opaque background pyramid filter MUST use a firefly-safe, symmetric separable or Kawase blur kernel in linear HDR space and expose optional blurred background sampling (`sceneColorLod`) to managed `@spatial` shaders.

#### Scenario: Managed spatial shader samples roughness-blurred opaque background

- **WHEN** a `@spatial` shader declares opaque color input and calls `sceneColorLod(uv, lod)`
- **THEN** both GLSL ES 3.00 and WGSL lowerings sample the mipmapped opaque pyramid with explicit LOD clamping and trigger pyramid generation for that view
