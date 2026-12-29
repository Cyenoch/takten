## ADDED Requirements

### Requirement: Named model parts through batching

A delivered model SHALL retain author-selected names on a mesh-bearing node or individual primitive and named ranges of triangles inside a merged primitive. A primitive declaration SHALL take precedence over a node default. Matching names on disjoint ranges SHALL select their union. Untagged gaps SHALL remain outside that selection.

#### Scenario: Rebuild a merged mesh

- **WHEN** a model joins a handle, its base and a surrounding object in one material and the author exports a revision with different geometry and reordered nodes
- **THEN** the same part name addresses just the tagged handle and base in both revisions, including in a scene that reuses the mesh
- **AND** the ordinary material draw remains batched

#### Scenario: Invalid range or name

- **WHEN** an author supplies a blank or oversized name, overlaps ranges, splits a triangle, supplies conflicting declarations or overruns the index or nonindexed vertex stream
- **THEN** compilation or loading identifies the asset and offending field before publishing the generation

#### Scenario: Missing part on replacement

- **WHEN** a replacement for a selected model drops a named part used by a direct selection
- **THEN** the binding error identifies the asset and part and the replacement cannot silently select a different surface
