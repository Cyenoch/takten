## ADDED Requirements

### Requirement: Reversed-Z-Aware Hi-Z Pyramid and Bounded Screen-Space Raymarching

Hi-Z depth pyramid downsampling, Hi-Z SSR traversal, and contact-shadow raymarching shaders MUST declare `precision highp float;` on WebGL2, apply the correct conservative reduction operator (`min` for standard-Z, `max` for reversed-Z), and bound loop iterations strictly to prevent GPU timeouts.

#### Scenario: Conservative Hi-Z reduction handles odd viewport dimensions without missing occluders

- **WHEN** a viewport has odd pixel width or height during Hi-Z mip generation
- **THEN** each mip downsample samples the extra border row/column (3x2, 2x3, or 3x3 conservative reduction) so thin distant geometry is never dropped from coarse Hi-Z cells

#### Scenario: Bounded traversal checks the actual surface

- **WHEN** a reflective pixel projects a ray across hierarchical cells
- **THEN** the shader visits at most 32 cells, uses the nearest-depth bound only to skip empty segments and validates each accepted hit at full resolution in view-space metres
- **AND** the traversal retains the native depth values and clip-space convention of the active camera on each backend
- **AND** intermediate levels preserve full single-precision depth even when the device supports only half-float HDR color targets

#### Scenario: Contact shadows and Hi-Z SSR operate identically under standard-Z and reversed-Z

- **WHEN** the same scene renders under WebGL2 standard-Z and WebGPU/WebGL2 reversed-Z
- **THEN** contact shadows and Hi-Z reflection hit masks match within sub-pixel tolerance with zero depth-inversion artifacts

### Requirement: High-Precision SMAA, Log-Luminance, Bokeh, and 3D LUT Shaders

SMAA 1x (3-pass LUT), FXAA 3.11, log-luminance histogram/downsample, CoC Bokeh, and 3D LUT shaders MUST execute coordinate math in `highp` across WebGL2 and WebGPU, preserving premultiplied alpha invariance (`0 <= rgb <= alpha`) and avoiding `NaN` on zero-luminance or zero-alpha pixels.

#### Scenario: Spatial AA preserves coverage at transparent silhouettes

- **WHEN** a half-transparent gray surface meets a clear background
- **THEN** both filters smooth the diagonal in premultiplied RGBA and preserve the interior and exterior colors when composited over black and white
- **AND** SMAA uses RG8 edge and RGBA8 weight targets with a single pair of immutable area and search tables per device

#### Scenario: Log-luminance reduction handles completely black frames safely

- **WHEN** auto-exposure evaluates an all-black frame (`luminance == 0`)
- **THEN** log-luminance clamps inputs with a positive epsilon before `log2` and clamps output exposure strictly within `[minEv, maxEv]` with zero `NaN` or `-Inf`

#### Scenario: 3D LUT lookup aligns texel centers across all cube sizes

- **WHEN** a `N x N x N` 3D LUT is sampled at RGB `(0, 0, 0)` and `(1, 1, 1)`
- **THEN** coordinates map through `rgb * ((N - 1.0) / N) + (0.5 / N)` so identity LUTs reproduce input colors within 8-bit quantization tolerance
