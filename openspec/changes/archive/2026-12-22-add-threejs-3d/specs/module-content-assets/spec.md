# Spec Delta

## ADDED Requirements

### Requirement: Portable model import

The content pipeline SHALL accept self-contained glTF 2.0 binary models with triangle meshes, embedded PNG or JPEG images, supported surfaces, skins, morphs and animation. It SHALL expose scene, material, clip, duration and bounds metadata by stable source path. Import, check and build SHALL report unsupported content, invalid references and ambiguous names with file and field or index context.

#### Scenario: Discover and reuse a model

- **WHEN** a valid model with two named scenes and an animated mesh is imported, renamed and then restored by undo
- **THEN** its preview, metadata, usages, prefab overrides and authored references follow each operation and its selectors still resolve

#### Scenario: Invalid or ambiguous data

- **WHEN** a file has an out-of-range accessor, external image URI, unsupported required extension, duplicate clip selector or invalid explicit scene name
- **THEN** the affected operation reports the location and cause, performs no external fetch and publishes neither a partial asset nor a substituted scene or clip

### Requirement: Portable model extensions

The importer SHALL preserve unlit materials, emissive strength, clearcoat, texture transforms and rigid mesh instances with translation, rotation and scale under the supported glTF extensions. It SHALL verify instance accessor types and matching counts and accept opaque or masked batch slots. Unsupported attribute, deformation or blended batch combinations SHALL identify the affected node and binding before publication, including during a material override.

#### Scenario: Transformed instances and an animated neighbor

- **WHEN** an author moves a model with three instanced unlit props and a separate emissive mesh playing a weight clip
- **THEN** all three props follow the model with their individual transforms, the mesh retains its emissive strength and only its morph targets follow the clip

#### Scenario: One image in different roles

- **WHEN** two slots reference the same image with different UV sets, transforms, samplers or color and data roles
- **THEN** the material preview and packaged render retain the correct sampling, UV transform and color interpretation for each binding

#### Scenario: Invalid instance data

- **WHEN** an instanced node has three translations and one scale, or an override requests blending on its masked slot
- **THEN** check and preview reject the specific binding with the source location and retain the previous usable generation

### Requirement: Model resource closure

A published model SHALL resolve only the buffers and images belonging to its validated generation. Import SHALL preserve the selected scene, authored material and clip selectors, default values and the correspondence between animation targets and nodes. An invalid binding or unavailable part SHALL identify the model and resource or binding path.

#### Scenario: Packaged dependency failure

- **WHEN** a published resource reference escapes the generation, an image fails to decode or a buffer view lies outside its supplied bytes
- **THEN** the loader rejects the candidate with the offending path before publishing it, without any external resource request or blank material substitution

#### Scenario: Reused names in a skeleton

- **WHEN** two joints share a display name and only the second is animated
- **THEN** the imported and packaged clip animates that joint by its source identity and preserves the other joint's authored pose

### Requirement: Complete model generations

An asset handle SHALL identify one logical model across loads. Its ready state SHALL cover all required geometry, images and material bindings. Reload SHALL publish a complete validated generation at a frame boundary, preserve the prior usable generation on failure and discard superseded results.

#### Scenario: Races and partial failure

- **WHEN** two reloads overlap, the newer one fails on an image and the older one finishes late
- **THEN** the last published model remains visible, the failing image is identified and a later valid replacement switches all views together under the original handle

#### Scenario: Changed selectors

- **WHEN** a replacement removes a clip or material slot still referenced by a live instance
- **THEN** the error locates the model and consumer selection and the live instance retains the complete previous generation

### Requirement: Shared model resource ownership

Instances and views SHALL share immutable source resources and hold independent poses and overrides. Distinct samplers for one image SHALL retain their own filtering and wrap modes. Unload, cancellation, replacement and scope exit SHALL release each owned resource once after its final consumer retires.

#### Scenario: Overlapping consumers

- **WHEN** two cameras and a thumbnail share a model, two materials use one image with different samplers and a 2D sprite uses the same image content
- **THEN** closing the thumbnail or unloading one instance preserves the other views, their sampling and the sprite, and closing the final consumer releases model residency

#### Scenario: Cancellation before readiness

- **WHEN** a scene closes after geometry is available but while an image is decoding
- **THEN** the partial load and any late result release their resources and cannot repopulate the closed scene
