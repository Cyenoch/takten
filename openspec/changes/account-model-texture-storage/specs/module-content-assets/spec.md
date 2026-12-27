# Spec Delta

## ADDED Requirements

### Requirement: Model texture residency accounting

Model admission SHALL reserve source and staging capacity before transferring model parts. Before publication or upload, the device estimate SHALL include the model buffers and each distinct texture allocation with all its mip levels. Live revisions SHALL retain their reservations through the last reader.

#### Scenario: One image has several bindings

- **WHEN** two model instances share a color image through different wrap modes and UV transforms, and the same image also supplies a linear map
- **THEN** the source budget includes the decoded image once and the device budget includes one color allocation and one linear allocation
- **AND** an independently allocated base-only version adds only its base level, and an image without a bound texture consumes only decoded capacity

#### Scenario: A replacement misses by one byte

- **WHEN** a held revision leaves one byte too little for a candidate with its own image storage
- **THEN** the loader reports the path, required and available device bytes, releases the candidate and preserves the held revision
- **AND** the candidate fits when the final reader of the held revision retires

#### Scenario: Recover a live model

- **WHEN** a device loses its textures and recreates them from a live source
- **THEN** the model retains one reservation through recovery and final release returns the capacity for reuse

#### Scenario: WebGPU widens joints

- **WHEN** a model uses unsigned byte joint indices and a WebGPU renderer expands the buffer on first draw
- **THEN** admission includes the expanded size and the same estimate applies after restoration
- **AND** a shared attribute is charged once across all meshes of the revision

#### Scenario: WebGL2 takes over at startup or after device loss

- **WHEN** WebGPU is requested and WebGL2 opens instead, including after recovery
- **THEN** admission, transfer limits and diagnostics use the connected renderer's layout for each live revision and each new load
- **AND** WebGL2 draws both previously uploaded and untouched models with the original attribute types and counts their original bytes without WebGPU padding
- **AND** a load finishing during recovery waits for the selected renderer or fails with the recovery error

### Requirement: Mixed vertex component types

The model compiler SHALL preserve mixed vertex component types without requiring a copy of the entire vertex record per component type on the device.

#### Scenario: Integer colors with floating-point positions

- **WHEN** a primitive has floating-point positions and normalized unsigned integer colors in a core glTF asset
- **THEN** the packaged model retains the values and normalization of both streams and can upload each once within their combined size including alignment
