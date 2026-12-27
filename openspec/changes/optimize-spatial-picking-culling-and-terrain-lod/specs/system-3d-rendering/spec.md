# Spec Delta

## ADDED Requirements

### Requirement: Low-allocation pick staging and instanced GPU picking

Picking SHALL use the first displayed frame by default. Staging SHALL reuse unreferenced matrix, joint and instance buffers of sufficient capacity. Disabling picking SHALL skip display snapshots and implicit selection warmup. Picking an `InstancedMesh` batch SHALL render all instances in one instanced draw call using a per-instance ID attribute and shared ID material, and SHALL honor custom `@spatial` shader alpha-cutoff masks.

#### Scenario: A game disables displayed picking

- **WHEN** the renderer disables spatial picking and draws a 3D scene with masked surfaces
- **THEN** the color view is published without retaining pick coverage and a pick reports unavailable

#### Scenario: A display advances while a reader waits

- **WHEN** a camera presents new frames while a pick waits for an earlier read and a separate portrait is held
- **THEN** the waiting pick uses the picture at request time and the portrait keeps its last successful publication
- **AND** a discarded canvas composite or a screenshot cannot replace the displayed canvas sample

#### Scenario: Picking inside a 500-instance batch and custom masked surface

- **WHEN** a 3D view draws a 500-instance rigid prop batch and a custom `@spatial` masked surface for 120 frames with no picks, then issues picks hitting an instanced prop and a cutout hole in the custom surface
- **THEN** pick-free frames record zero per-frame picking buffer allocations, the instanced pick submits one instanced ID draw call identifying the exact hit entity, and picking through the custom shader's discarded hole resolves the object behind it

### Requirement: Opaque textured wall interior occlusion

`Interior3D` conservative occlusion culling SHALL accept opaque `Surface3D` box walls that carry `texture`, `normalMap` or `emissiveMap` bindings whenever `alphaMode` is `"opaque"`, facing is valid, and neither `Cutaway3D` nor a transparent/discard custom shader is attached, while reusing scratch math storage across frames.

#### Scenario: Textured opaque building hides interior props until doorway opens

- **WHEN** an `Interior3D` room enclosed by six textured opaque `Surface3D` walls contains props and a doorway `Opening3D` facing away from the camera, then the camera orbits around to look through the doorway
- **THEN** interior props are culled while the camera sees only the textured exterior walls, appear immediately when the doorway enters view, and changing a wall to `alphaMode: "mask"` conservatively admits the room

### Requirement: Analytic terrain tangents and continuous LOD vertex morphing

`heightfieldMesh` SHALL provide analytic tangents. `Terrain3D` SHALL morph interior heights and normals continuously with fixed edges and unchanged collision geometry. Zero morph band SHALL keep a fixed stride. Each view SHALL use its projection, raster size, minimum distance and pixel tolerance. Managed terrain SHALL retain frustum and range culling.

#### Scenario: Camera glides across terrain LOD morph band

- **WHEN** a perspective camera moves continuously across a normal-mapped `Terrain3D` tile's LOD transition range from `stride = 1` to `stride = 2` on WebGL2 and WebGPU
- **THEN** interior vertices morph smoothly without sudden silhouette popping or perimeter cracks between neighboring tiles, normal-mapped lighting remains free of triangle faceting, a simultaneous zoomed view retains the detail required by its pixel tolerance, and physical heightfield collision queries stay identical to the exact source grid
