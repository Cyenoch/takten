# Spec Delta

## ADDED Requirements

### Requirement: Offline normal-variance roughness mipmap prefiltering

When `@takten/media` prepares 3D textures or glTF model materials with pre-baked mipmaps that pair a tangent-space normal map with a metallic-roughness map, the pipeline SHALL support deterministic offline variance prefiltering that measures each normal mip level's sub-texel mean vector length before renormalization and folds the lost normal variance into the paired roughness mip levels. Color mipmap chains SHALL downsample in linear light before transfer encoding.

#### Scenario: Paired high-frequency normal and smooth roughness maps across mip levels

- **WHEN** a 3D material pairs a high-frequency checkerboard-bump normal map with a uniform low-roughness (`0.1`) metallic-roughness map and enables mipmap variance prefiltering across two repeated builds
- **THEN** both builds emit identical deterministic bytes, base level `0` preserves the authored `0.1` roughness, coarser mip levels increase roughness monotonically according to sub-texel normal dispersion, and flat normal regions keep their original roughness unchanged
