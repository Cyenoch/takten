## ADDED Requirements

### Requirement: Instanced Bone-Palette and VAT Vertex Skinning Across Backends

Instanced skinning and VAT vertex shaders MUST fetch per-instance joint matrices or baked vertex displacements using a per-instance row attribute (`tkSkinRow`) across WebGL2 and WebGPU, producing results matching non-instanced `SkinnedMesh` rendering in color, shadow depth, and pick passes.

#### Scenario: Instanced skinned mesh matches single-mesh pose and normals

- **WHEN** an animated `SkinnedMesh` renders through the instanced bone-palette shader on WebGL2 or WebGPU
- **THEN** vertex positions and transformed normals match individual `SkinnedMesh` evaluation within `1e-4` world units across color, shadow-map, and GPU-pick passes

#### Scenario: Instanced skinning honors mobile float texture capability limits

- **WHEN** a host supports `RGBA16F` but not `RGBA32F` vertex texture fetch
- **THEN** the bone-palette uploader selects a supported float/half-float texture format (or falls back deterministically to individual `SkinnedMesh` draws when vertex texture fetch is unsupported) without WebGL/WebGPU validation errors
