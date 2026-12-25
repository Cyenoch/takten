## ADDED Requirements

### Requirement: Quantized and Meshopt-Compressed Model Assets

`@takten/media` and `@takten/assets` MUST support offline `KHR_mesh_quantization` and `EXT_meshopt_compression` with vertex-cache optimization during model compilation, recording both compressed transfer size and decoded GPU buffer size in `ModelDescriptor3D`.

#### Scenario: Compiled model shrinks delivery bytes while preserving bounded vertex precision

- **WHEN** `compileModel` compiles a rigid or skinned GLB with compression enabled
- **THEN** vertex attributes are quantized within configured position/normal/UV tolerances, reordered for post-transform vertex cache locality, compressed with `EXT_meshopt_compression`, and validated by `gltf-validator`

#### Scenario: Model descriptor tracks decoded device bytes accurately

- **WHEN** a Meshopt-compressed model is loaded at runtime
- **THEN** `ModelBudget` reserves transfer bytes from the compressed buffer size and GPU device bytes from the uncompressed accessor byte size declared in the descriptor

### Requirement: Deterministic Offline MikkTSpace Tangent Generation

Model compilation MUST generate deterministic `TANGENT` attributes using MikkTSpace for normal-mapped triangle primitives that supply `POSITION`, `NORMAL`, and `TEXCOORD_0` without an authored `TANGENT` attribute.

#### Scenario: Normal-mapped mesh without tangents receives MikkTSpace tangents at build time

- **WHEN** `compileModel` processes a normal-mapped primitive lacking `TANGENT`
- **THEN** the compiled primitive includes a validated unit `VEC4` `TANGENT` attribute (with handedness in `.w`) identical across repeated builds

#### Scenario: Existing authored tangents are preserved intact

- **WHEN** an input GLB primitive already provides valid `TANGENT` data
- **THEN** `compileModel` preserves the authored tangents without overwriting them

### Requirement: Expanded glTF 2.0 PBR Material Profile

The model profile (`packages/tools/media/src/models/profile.ts`) MUST accept `KHR_materials_ior`, `KHR_materials_specular`, `KHR_materials_sheen`, `KHR_materials_iridescence`, `KHR_materials_anisotropy`, `KHR_materials_transmission`, and `KHR_materials_volume`, while splitting shared textures whose color and linear-data roles conflict.

#### Scenario: Shared texture across sRGB and linear PBR extension slots is split automatically

- **WHEN** a glTF material references the same texture index in both an sRGB slot (such as `sheenColorTexture` or `specularColorTexture`) and a linear data slot (such as `sheenRoughnessTexture` or `anisotropyTexture`)
- **THEN** `splitTextureRoles` assigns distinct texture indices so runtime color-space bindings never conflict

#### Scenario: Unsupported or external-URI extensions continue to fail explicitly

- **WHEN** an input model declares an unapproved glTF extension or an extension with external URIs
- **THEN** `checkProfile` rejects the model with the exact JSON pointer and extension name

### Requirement: Voxel PBR Swatches and Offline Baked Corner AO

The `.voxel` schema and GLB exporter MUST support optional per-swatch PBR properties (`roughness`, `metalness`, `emissive`, `emissiveIntensity`) and opt-in deterministic 8-neighbor corner ambient occlusion with anisotropy-free quad triangulation.

#### Scenario: Matte-only voxel assets preserve existing single-atlas output

- **WHEN** a `.voxel` document uses only plain `#rrggbb` hex palette entries and disables baked corner AO
- **THEN** `encodeVoxel` emits a single albedo PNG atlas without extra metallic-roughness or emissive textures

#### Scenario: Metallic and emissive voxel swatches pack compact PBR maps

- **WHEN** a `.voxel` palette specifies non-default `roughness`, `metalness`, or `emissive` on one or more swatches
- **THEN** `encodeVoxel` emits matching packed `metallicRoughnessTexture` (G=roughness, B=metalness) and/or `emissiveTexture` atlases with `KHR_materials_emissive_strength` when `emissiveIntensity > 1`

#### Scenario: Baked voxel corner AO flips quad diagonals to prevent shading anisotropy

- **WHEN** baked corner AO is enabled during voxel meshing
- **THEN** each face corner evaluates deterministic 8-neighbor occlusion (`side1 && side2 ? 0 : 3 - (side1 + side2 + corner)`), greedy merging merges only AO-compatible cells, and each quad splits along the diagonal minimizing occlusion anisotropy
