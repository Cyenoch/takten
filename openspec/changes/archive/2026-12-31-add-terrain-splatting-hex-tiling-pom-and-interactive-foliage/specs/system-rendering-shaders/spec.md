## ADDED Requirements

### Requirement: Managed linear material layers

A managed spatial shader SHALL sample packed linear material layers with an integer layer selector and explicit UV gradients on WebGL2 and WebGPU. The renderer SHALL preserve the independent data channels, use a single sampled texture binding for the layers, filter each layer independently, and manage the resource for the lifetime of the source and device.

#### Scenario: Two ground materials meet at grazing angles

- **WHEN** adjacent fragments sample different material layers with repeating coordinates and the same projected gradients
- **THEN** each sees its own filtered texels and continuous wrap, including normal components at fractional coverage or zero in the fourth channel

#### Scenario: Layered material is replaced or reloaded

- **WHEN** a layered input is replaced, its device is restored, or the view is released
- **THEN** subsequent frames sample only the committed resource for the current device and unused copies are released

### Requirement: Spatial maps with independent sRGB and alpha channels

On WebGL2 and WebGPU a spatial shader SHALL sample a `*.srgba.png` through the existing map input with hardware sRGB filtering for RGB and an independent linear alpha channel. The renderer SHALL preserve the source bytes during import and upload, share one native texture and its mip chain across sampler views, and honour each binding's filtering, wrapping and UV transform.

#### Scenario: Low visibility does not change the material weights

- **WHEN** a shader samples pixels with the same RGB and different alpha values including zero alongside repeating detail and linear material layers
- **THEN** the RGB weights agree within texture precision and the separate alpha values remain available at the same coordinates

#### Scenario: A map is shared across views and restored

- **WHEN** a clamped and a repeating binding read the same map before and after device recovery
- **THEN** both read their own addressed texels with one copy on the active device, and releasing the last source releases the texture and its mip levels

### Requirement: Gradient-Preserving Hex-Tiling and Triplanar Normal Reorientation

Stochastic hex-tiling shaders MUST pass analytically rotated `dFdx(uv)` / `dFdy(uv)` into `textureGrad` / `textureSampleGrad`, rotate sampled tangent normals back into surface tangent space, and run in `precision highp float;` so tile boundaries never spark mipmap discontinuities or specular seams.

#### Scenario: Hex cell boundary produces zero mipmap seam lines at grazing angles

- **WHEN** a hex-tiled floor is viewed at an 80-degree grazing angle across hexagonal cell transitions
- **THEN** each of the 3 hex taps supplies its rotated screen-space UV Jacobian to `textureGrad` so all taps select identical mip levels with zero boundary sparkle

#### Scenario: Triplanar UDN/Whiteout normal blending preserves outward surface orientation

- **WHEN** triplanar normal maps are sampled along X, Y, and Z projection planes on negative-facing cliffs
- **THEN** sign-corrected Whiteout/UDN normal blending preserves right-handed world normals without flipping lighting on `-X`, `-Y`, or `-Z` faces

### Requirement: High-Precision POM Raymarch Bounds and Foliage Vertex Deformation

POM shaders MUST clamp tangent-space view ray slopes, bound loop iterations strictly per quality tier, and execute in `precision highp float;`; foliage wind and actor-bend vertex shaders MUST match identically across color, shadow-map, and GPU-pick passes.

#### Scenario: Grazing POM view ray stays bounded and finite

- **WHEN** a camera views a POM surface nearly edge-on (`dot(N, V) -> 0`)
- **THEN** parallax step count scales up smoothly within the tier maximum and `parallaxScale / max(V.z, minZ)` clamps safely with zero `Inf` or UV smearing

#### Scenario: Wind-swaying foliage shadows match rendered blades

- **WHEN** a `Foliage3D` instanced batch casts shadows while swaying in `WindField3D`
- **THEN** the shadow depth shader evaluates the exact same deterministic vertex wind and actor-bend displacement so blade shadows stay anchored to blade tips

### Requirement: Shared wind and coverage across spatial passes

WebGL2, browser WebGPU and native SHALL apply the same wind, local anchor, interaction field and distance response to the selected model material after placing each occurrence. The field SHALL track the displayed camera in world space and expire with its owner. A rigid level transition SHALL preserve complementary opaque and cutout coverage through depth, color, outline and shadow passes. Renderers with displayed picking SHALL use the same coverage and origin for the selected pixel.

#### Scenario: Restore and move between views

- **WHEN** a bender crosses a field texel boundary, the view pans, another camera renders, and a saved scene is restored
- **THEN** the wake remains at the world-space contact until it recovers, the other view samples its own region and the restored scene inherits no stale compression
- **AND** roots, rigid atlas samples and unaffected material slots remain fixed

#### Scenario: A masked plant is picked in a held image

- **WHEN** a view holds the old picture while the wind and geometric detail change in a live view
- **THEN** the held pick uses the displayed displacement, cutout and transition and the live view uses the new values
