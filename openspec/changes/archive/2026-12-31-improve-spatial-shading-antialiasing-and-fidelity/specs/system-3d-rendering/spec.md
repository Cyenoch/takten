# Spec Delta

## ADDED Requirements

### Requirement: Shading-normal specular anti-aliasing

Lit 3D surfaces SHALL filter specular microfacet roughness using rotation-invariant screen-space derivatives of the final shading normal in `highp`, expanding GGX roughness variance (`alpha^2`) bounded by a configurable maximum threshold so both curved geometry and high-frequency normal maps remain temporally stable without firefly shimmering. Quality tiers SHALL control activation and bounds.

#### Scenario: Normal-mapped metallic surface under camera orbit and roll

- **WHEN** a low-roughness normal-mapped sphere and receding tiled metallic floor orbit and roll 45 degrees under directional and environment lighting at medium and high quality
- **THEN** specular energy remains free of single-pixel shimmering spikes, rolling the camera 45 degrees produces consistent roughness expansion, and disabling specular anti-aliasing restores unfiltered baseline highlights

### Requirement: Horizon specular occlusion for normal-mapped lighting

Normal-mapped lit 3D surfaces illuminated by image-based environment lighting SHALL attenuate indirect specular reflections smoothly when the perturbed reflection vector dips below the geometric surface horizon, eliminating sub-horizon rim light leakage while leaving flat unperturbed surfaces unaffected.

#### Scenario: Grazing normal-mapped silhouette under bright environment

- **WHEN** a rough-to-glossy cylinder with a steep normal map is lit by a bright environment map at grazing view angles
- **THEN** texels whose perturbed reflection direction points below the geometric normal horizon attenuate smoothly toward zero indirect specular contribution, while texels facing into the upper hemisphere retain full environment reflection

### Requirement: Hashed alpha testing for spatial cutouts

`Surface3D.alphaMode` SHALL support `"hash"`, enabling order-independent, distance-stable spatial hashed alpha testing with depth writes across opaque rendering, shadow casting and displayed frame picking on both WebGL2 and WebGPU without requiring back-to-front polygon sorting.

#### Scenario: Intersecting foliage cards across distance and displayed picking

- **WHEN** intersecting semi-transparent cutout cards with `alphaMode: "hash"` are viewed from opposing camera angles, recede across multiple mip levels, cast directional shadows and receive a displayed-frame pick query
- **THEN** overlapping cards maintain stable visual density without popping or sorting flips, cast matching hashed shadows, and resolve picks strictly on surviving covered fragments with zero transparent sort splits

### Requirement: Spatial display-transfer debanding

Encoding linear 3D render targets into 8-bit display targets SHALL apply deterministic screen-space triangular-PDF debanding dither clamped to `[0, alpha]` so premultiplied alpha invariants hold and smooth sky, fog and lighting gradients avoid visible 8-bit banding. Diagnostic and exact-reference captures SHALL be able to disable debanding explicitly.

#### Scenario: Smooth fog and sky gradient on 8-bit output

- **WHEN** a 3D view with exponential height fog and a low-contrast sky gradient encodes into an 8-bit display target with debanding enabled and then with debanding disabled for reference comparison
- **THEN** enabled output keeps every premultiplied pixel within `0 <= rgb <= alpha` and eliminates stair-step banding across shallow gradients, while disabled output reproduces exact deterministic un-dithered values on both WebGL2 and WebGPU
