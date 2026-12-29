## ADDED Requirements

### Requirement: Native geometry with shared vertex storage

A native client SHALL be able to prepare multiple triangle index sets for one resident vertex allocation. The host SHALL validate every set against the source vertex count and layout, preserve its skin binding and make each mesh independently releasable. The backend SHALL charge vertex storage once through the final reference and account for each retained index buffer.

#### Scenario: Retire the initial mesh first

- **WHEN** two indexed views share a skinned vertex buffer and the first mesh is destroyed
- **THEN** the second still draws its selected triangles with its own shadow identity and the vertex storage remains charged until its final owner retires

#### Scenario: Reject an incomplete or out-of-range triangle

- **WHEN** preparing a new indexed view references a missing mesh, a partial triangle or a vertex beyond the source allocation
- **THEN** the error identifies the bad reference, the source remains usable and the rejected view consumes no resident allocation
