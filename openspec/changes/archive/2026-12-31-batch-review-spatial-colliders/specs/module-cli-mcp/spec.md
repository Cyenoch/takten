# Spec Delta

## ADDED Requirements

### Requirement: Review a collision set from tools

CLI and MCP SHALL expose the same combined preview, individual diagnostics and all-or-nothing acceptance as the editor. Acceptance SHALL apply only the reviewed candidate and project revision. Existing single-recipe requests SHALL use the same placement rules.

#### Scenario: A source changes after review

- **WHEN** a tool previews two recipes and a referenced proxy changes on disk before acceptance
- **THEN** acceptance identifies the stale input and neither placement is written
- **AND** a fresh preview and acceptance from the same source selection produce the reviewed colliders in the built scene

#### Scenario: Inspect the same pending changes from two clients

- **WHEN** CLI and MCP review a set containing an unsaved voxel change against the same session revision
- **THEN** both show matching costs, affected placements and candidate identity, with geometry available through the existing bounded inspection operation
