# Spec Delta

## ADDED Requirements

### Requirement: Pre-baked multi-mip compressed textures for 3D delivery

`@takten/media/textures` and `@takten/media/models` SHALL support deterministic offline multi-mip ASTC encoding (`4x4` through `12x12`) for 3D color textures with linear-light mip downsampling and conventional image fallbacks. Loaders SHALL reject corrupt or truncated containers with the asset path before GPU upload, and residency accounting SHALL report actual compressed mip-chain bytes.

#### Scenario: Build and validate a multi-mip NPOT 3D ASTC asset

- **WHEN** a project configures `@takten/media/textures` with `mipmaps: true` and `block: "8x8"` for a 300×180 terrain texture and a glTF model color image, then builds twice
- **THEN** both builds emit identical deterministic multi-mip compressed payloads covering every NPOT level down to `1x1` alongside their fallback images, a truncated payload fails load with the offending path, and numeric data maps reject large-block lossy compression rules
