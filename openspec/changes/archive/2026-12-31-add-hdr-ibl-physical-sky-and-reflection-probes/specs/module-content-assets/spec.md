## ADDED Requirements

### Requirement: Linear HDR Environment Asset Pipeline

`@takten/assets`, `@takten/media`, and the 3D renderer MUST support `.hdr` (Radiance RGBE) and `.exr` linear high-dynamic-range environment assets with structural validation, linear float decoding, and explicit memory budget accounting.

#### Scenario: HDR environment preserves luminance above unity

- **WHEN** a project loads a `.hdr` or `.exr` environment asset into `Environment3D.image` or `Sky3D.image` on a host with `halfFloatTargets`
- **THEN** the renderer uploads linear half-float (`RGBA16F`) texels preserving radiances above `1.0` for PMREM prefiltering and sky display, and records exact GPU bytes in the resource ledger

#### Scenario: Malformed HDR or EXR asset fails explicitly with file context

- **WHEN** build compilation or runtime loading encounters a truncated, unsupported compression, or non-finite `.hdr`/`.exr` payload
- **THEN** the loader fails explicitly with the asset path and diagnostic reason rather than substituting silent black data

#### Scenario: Hosts without half-float render targets use deterministic LDR fallback

- **WHEN** a target device reports `halfFloatTargets === false`
- **THEN** the renderer converts the HDR environment using a deterministic bounded exposure/RGBM-compatible range into `UnsignedByteType` targets so IBL remains finite and leak-free
