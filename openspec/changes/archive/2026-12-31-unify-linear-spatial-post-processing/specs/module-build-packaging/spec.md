# Spec Delta — B1–B2 · REQ-004, REQ-005, BUG-002, BUG-005

## ADDED Requirements

### Requirement: Ahead-of-time camera post programs

Builds and checks SHALL compile reachable managed post shader entries and reflect their stage, color, depth, inverse projection and parameter layout for each configured backend. They SHALL reject incompatible cameras, conflicting mappings, missing inputs and excessive layouts with target and source locations before replacing valid output. Offline checks SHALL require no graphics device.

#### Scenario: Inspect a bad source

- **WHEN** a program lacks its entry, exceeds a uniform limit, requests depth on a planar view or combines conflicting camera and color-adjustment tone maps
- **THEN** the diagnostic names the backend, asset, original line and column or responsible camera field, and required and available capacity where relevant
- **AND** the last accepted generation remains usable

#### Scenario: Compile a reachable depth helper

- **WHEN** a shader accesses world position through a helper and another has the same helper unreachable
- **THEN** the first declares depth and inverse projection in both generated variants, the second incurs neither read and both share uniform offsets and source locations

### Requirement: Spatial HDR profile qualification

The selected profile SHALL require renderable, blendable and filterable floating-point attachments for HDR. A lower-precision selection SHALL report `hdrUnavailable` and use a declared alternative for effects requiring highlights above one. Unsupported mandatory effects SHALL fail qualification.

#### Scenario: An endpoint cannot blend floating-point color

- **WHEN** a build profile lacks HDR or the device fails the blend check for the requested profile
- **THEN** the declared alternate layer or threshold runs on linear RGBA8 with the reason visible, or a mandatory HDR configuration fails before publication or readiness
