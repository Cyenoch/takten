# Spec Delta

## ADDED Requirements

### Requirement: Spatial mipmapping and hardware anisotropic filtering

Static linear-filtered 3D surfaces and default glTF samplers SHALL generate or consume mipmaps. Explicit glTF filters SHALL be preserved. Live render targets and dynamic canvases SHALL default to one level and generate mips for non-default linear sampling. Only linear magnification, minification and mip interpolation together SHALL allow anisotropy above one on WebGL2 and WebGPU.

#### Scenario: Grazing floor and voxel prop in one view

- **WHEN** a perspective camera views a receding linear-filtered terrain plane alongside a nearest-filtered voxel model at high quality
- **THEN** the terrain plane samples with the tier-bounded hardware anisotropy and remains sharp at shallow grazing angles while the voxel model retains crisp texel edges with anisotropy disabled

#### Scenario: Shared model texture with distinct samplers

- **WHEN** two glTF materials share one image with one using linear mipmap filtering and another using nearest filtering on WebGL2 and WebGPU
- **THEN** only the linear trilinear binding enables anisotropy above one, both backends agree within tolerance, and zero graphics validation errors occur

#### Scenario: A live target returns to default sampling

- **WHEN** a linear camera target loses its last transformed reader and the default binding remains active
- **THEN** the renderer retires the optional mip chain and keeps the single-level conversion

### Requirement: Spatial sampler limits and storage

The renderer SHALL cap anisotropy by the device and active tier (low 1, medium 4, high 8). `Surface3D.anisotropy` SHALL accept integers from 0 to 16. Zero selects the tier default and a positive value caps the request. WebGL2 without the extension SHALL use one. WebGPU SHALL allow the driver to clamp requests further. Compatible sampler views SHALL share physical storage.

#### Scenario: Material migration and live quality changes

- **WHEN** an older surface with no anisotropy field migrates to version 3 and a second material caps the same image at two
- **THEN** the first follows quality changes, the second respects its ceiling, and compatible image regions share one charged mip chain across distinct wrapping, UV transforms and limits

#### Scenario: Frozen coverage outlives its producer

- **WHEN** a retained selection reads an old transformed sampler while its source or filter changes
- **THEN** the old conversion remains available and counted once until its last reader releases it, and idle transformed-only views release their storage

#### Scenario: A frozen masked model survives a quality change

- **WHEN** a frozen target and a live view display a masked glTF model and the quality tier changes
- **THEN** live materials and their `SurfaceOverride3D` clones use the new tier, frozen picks retain the original image and sampler, and both share the same physical mip chain until their readers release it

### Requirement: Independent detail texture binding

A managed spatial writer SHALL accept an optional `detail` texture handle. A shader reading it SHALL require a valid handle before publishing its first sample. It SHALL repeat on both axes, use the individual source's mip and filter policy and respect the surface anisotropy limit. The renderer SHALL track both inputs for target ordering, visibility, conversion storage and release.

#### Scenario: Independent map and detail updates

- **WHEN** a writer commits both images, later changes only one and then attempts to replace a required image with zero
- **THEN** the first change retains the other image, the invalid update preserves the complete previous sample, and a time-only commit preserves both images

#### Scenario: Bound detail lifetime and feedback

- **WHEN** a surface reads one image through clamped map and repeated detail views
- **THEN** the views share compatible physical storage, an unavailable image suppresses the draw, the detail-only view retires after its last use and a read of a writing or later target identifies the offending shader and input

### Requirement: Perspective sky filtering

Perspective views SHALL select the visible sky's linear mip level from its equirectangular resolution and projection in physical pixels. Longitude SHALL wrap continuously and latitude SHALL clamp at the poles.

#### Scenario: Small perspective view minifies the sky

- **WHEN** a perspective view minifies the sky image
- **THEN** the sky and WebGL2 horizon blend sample the same panorama level across the longitude seam, magnified and orthographic views use level zero, and lighting retains its own roughness selection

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

### Requirement: Observable lifetime of managed shader inputs

A spatial surface or post-processing writer SHALL expose a read-only `isCurrent()` query for its ownership of the target. This query SHALL reflect the same lifetime check as a write. Invalidated writers SHALL still reject writes.

#### Scenario: Rebind a surface after a context loss or timeline replacement

- **WHEN** the rendering device or the owning timeline changes, the component is removed, or a newer writer takes its place
- **THEN** the old writer reports false and the new writer can publish its current inputs without interference from releasing the old one

#### Scenario: Reject an invalid value while retaining ownership

- **WHEN** a writer receives invalid input for one sample
- **THEN** the last valid sample is retained and the writer still reports true until released or invalidated

### Requirement: Deblocking diagnostic inspection and difference visualization

The spatial renderer SHALL expose a presentation-only diagnostic mode for deblocking verification that supports toggling deblocking on or off, split-screen comparison, and amplified absolute-difference output (`abs(on - off) * gain`, defaulting to `8`) without mutating simulation state.

#### Scenario: Visualize active block-edge filter footprint

- **WHEN** diagnostic inspection renders a `12x12` synthetic checkerboard texture in amplified difference mode with gain `8`
- **THEN** interior block pixels render black, active block-boundary pixels highlight the exact mip-level block lattice, and toggling deblocking off reduces the difference image to zero without changing simulation hashes
