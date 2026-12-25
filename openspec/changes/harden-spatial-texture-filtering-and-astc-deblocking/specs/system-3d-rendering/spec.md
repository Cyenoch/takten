# Spec Delta

## ADDED Requirements

### Requirement: Spatial mipmapping and hardware anisotropic filtering

Linear-filtered 3D surface and model textures SHALL generate or consume mipmaps by default and apply hardware anisotropic filtering bounded by device limits and the active quality tier. Nearest-filtered textures SHALL keep anisotropy at one. WebGL2 sampler bindings and WebGPU samplers SHALL enforce identical linear-filter eligibility rules.

#### Scenario: Grazing floor and voxel prop in one view

- **WHEN** a perspective camera views a receding linear-filtered terrain plane alongside a nearest-filtered voxel model at high quality
- **THEN** the terrain plane samples with the tier-bounded hardware anisotropy and remains sharp at shallow grazing angles while the voxel model retains crisp texel edges with anisotropy disabled

#### Scenario: Shared model texture with distinct samplers

- **WHEN** two glTF materials share one image with one using linear mipmap filtering and another using nearest filtering on WebGL2 and WebGPU
- **THEN** only the linear trilinear binding enables anisotropy above one, both backends agree within tolerance, and zero graphics validation errors occur

### Requirement: Native GPU compressed textures in spatial scenes

When a graphics device supports ASTC and a standalone 3D texture or 3D model image ships a pre-baked multi-mip ASTC variant, the renderer SHALL upload the compressed mip chain directly to the GPU without decoding it into an uncompressed RGBA render target. Devices lacking ASTC support SHALL load the declared uncompressed fallback transparently.

#### Scenario: Direct compressed upload on ASTC-capable hosts

- **WHEN** a 3D surface and a glTF model reference assets with pre-baked multi-mip ASTC variants on an ASTC-capable device
- **THEN** both upload compressed mip levels directly, GPU texture memory metrics report compressed mip-chain bytes rather than RGBA8 bytes, and disabling ASTC capability falls back to the uncompressed image with matching visual orientation and color space

### Requirement: Mipmap- and anisotropy-aware block-edge deblocking

Spatial surfaces using large-block ASTC textures (`6x6` through `12x12`) SHALL support opt-in GPU block-edge deblocking across both trilinear-only and hardware anisotropic modes. The filter SHALL use `highp` 2×2 UV Jacobian singular values, exact NPOT mip dimensions, explicit-gradient neighbor taps and interior early-out skipping, and SHALL bypass fallback images, numeric data maps and single-block coarse mips.

#### Scenario: Synthetic per-mip checkerboard under trilinear and grazing anisotropic views

- **WHEN** a non-power-of-two multi-mip surface carries a synthetic `12x12` block-aligned checkerboard in every mip level and is rendered face-on through trilinear transitions, at an 8:1 grazing angle with 8x anisotropy, and rotated 45 degrees diagonally
- **THEN** block interiors show near-zero change between deblocking on and off, while block seams at every sampled mip level show aligned smoothing with zero derivative spikes across mip transitions on both WebGL2 and WebGPU

#### Scenario: Uncompressed fallback and data-map guard

- **WHEN** a surface enables deblocking on a texture whose host falls back to PNG, or on a normal or metallic-roughness map, or on a low quality tier with deblocking disabled
- **THEN** the deblocking filter is bypassed and sampling incurs zero extra neighbor fetches

### Requirement: Deblocking diagnostic inspection and difference visualization

The spatial renderer SHALL expose a presentation-only diagnostic mode for deblocking verification that supports toggling deblocking on or off, split-screen comparison, and amplified absolute-difference output (`abs(on - off) * gain`, defaulting to `8`) without mutating simulation state.

#### Scenario: Visualize active block-edge filter footprint

- **WHEN** diagnostic inspection renders a `12x12` synthetic checkerboard texture in amplified difference mode with gain `8`
- **THEN** interior block pixels render black, active block-boundary pixels highlight the exact mip-level block lattice, and toggling deblocking off reduces the difference image to zero without changing simulation hashes
