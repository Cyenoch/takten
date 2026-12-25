# Spec Delta

## ADDED Requirements

### Requirement: Exact sRGB transfer and firefly-free 13-tap Bloom

Linear HDR post-processing stages SHALL convert between linear and display sRGB using exact IEC 61966-2-1 EOTF/OETF equations instead of `pow(2.2)` approximations. `BloomPass` SHALL apply 4-group partial Karis luminance weighting on its initial prefilter downsample to suppress sub-pixel HDR fireflies and SHALL use a 13-tap overlapping downsample filter across both WebGL2 and WebGPU.

#### Scenario: Moving sub-pixel HDR specular highlight under Bloom

- **WHEN** a single bright linear specular pixel (`luminance = 40.0`) translates by half a pixel across frames through `BloomPass` on WebGL2 and WebGPU
- **THEN** bloom intensity remains temporally stable without firefly popping or pulsing, midtone post-pass color transfer matches exact sRGB within 1 LSB, and both backends agree within declared tolerance
