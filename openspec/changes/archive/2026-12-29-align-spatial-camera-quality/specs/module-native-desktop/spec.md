## ADDED Requirements

### Requirement: Native camera submission and optical resources

The native renderer SHALL submit each refreshed camera's admitted spatial effects through the versioned frame interface and execute the shared WGSL on its device. Runtime and host SHALL reject incompatible layouts before invoking layout-dependent symbols. A frame SHALL account for the actual pass and texture costs of its selected views. Preparation, display and release SHALL share the same resource ownership.

#### Scenario: A stale host

- **WHEN** a runtime opens a library with an earlier camera layout
- **THEN** startup reports the expected and provided ABI before submitting any frame or invoking a symbol that requires the new layout

#### Scenario: Two active cameras and a held portrait

- **WHEN** two cameras use different optics and a portrait holds its published target between updates
- **THEN** the active views produce independent results, share immutable resources and report view costs without charging the held portrait for a new pass
- **AND** lowering quality, disabling effects, resizing or releasing the last view retires unused work and storage

#### Scenario: Interrupted camera preparation

- **WHEN** a lens pipeline or input fails to prepare or the device is replaced during setup
- **THEN** the failed preparation identifies the affected operation, releases partial allocations once and leaves subsequent views free of stale resources
