## ADDED Requirements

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
