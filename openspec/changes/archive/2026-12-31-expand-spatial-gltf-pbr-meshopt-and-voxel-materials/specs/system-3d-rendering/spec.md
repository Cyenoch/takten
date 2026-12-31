## ADDED Requirements

### Requirement: Runtime Meshopt Decoding and Extension Validation

`packages/backends/render-pixi/src/three/modelLoader.ts` MUST register the bundled Meshopt decoder on `GLTFLoader`, permit validated `EXT_meshopt_compression` metadata on `bufferViews`, and enforce strict color-vs-data texture role checks across all supported glTF PBR extensions.

#### Scenario: Meshopt-compressed model loads cleanly without network fetches

- **WHEN** `loadModel` loads a compiled model declaring `EXT_meshopt_compression` and `KHR_mesh_quantization`
- **THEN** `GLTFLoader` decodes compressed buffer views locally through the bundled Meshopt decoder using `PlatformApi.fetchBytes` without opening external URLs

#### Scenario: Conflicting texture color-space binding in an extension fails explicitly

- **WHEN** a compiled model descriptor binds the same texture index to both an sRGB extension slot and a linear data slot
- **THEN** `checkBindings` rejects the descriptor with the offending texture index and path before GPU upload

### Requirement: Expanded PBR Material Maps on Surface3D

`Surface3D` in `@takten/graphics3d` and `Surfaces` in `render-pixi` MUST support `roughnessMap`, `metalnessMap`, `aoMap`, `aoMapIntensity`, `lightMap`, and `lightMapIntensity` texture bindings on `standard` and `physical` surfaces with linear data decoding for roughness, metalness, and AO maps.

#### Scenario: Surface3D binds linear roughness, metalness, and AO maps on primitives and slot overrides

- **WHEN** an entity configures `Surface3D` with `roughnessMap`, `metalnessMap`, and `aoMap`
- **THEN** `Surfaces.bind` samples all three maps in linear `"data"` role and attaches them to the Three.js `MeshStandardMaterial` or `MeshPhysicalMaterial` across WebGL2 and WebGPU

#### Scenario: Surface3D lightMap binds on UV1 without altering base albedo color space

- **WHEN** a mesh with `TEXCOORD_1` (`uv1`) defines `Surface3D.lightMap` and `lightMapIntensity`
- **THEN** the renderer samples the lightmap in linear/sRGB-decoded color space on `uv1` and modulates indirect diffuse irradiance without corrupting `uv0` albedo coordinates
