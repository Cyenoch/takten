## ADDED Requirements

### Requirement: Inspectable collision plans

CLI and MCP SHALL offer the editor's collision plan, dry run, acceptance and inspection against a named project snapshot. Reports SHALL identify source and recipe revision, selected geometry, physical fingerprint, affected uses, costs, limits and located errors. Large results SHALL have bounded pages tied to that snapshot.

#### Scenario: Unsaved source and a competing edit

- **WHEN** an attached client previews an unsaved voxel cut, another requests saved input and a third changes the placement before acceptance
- **THEN** each preview matches its chosen revision, stale acceptance and continuation report the conflict, and no partial edit reaches the project

#### Scenario: Find a bad proxy without downloading its mesh

- **WHEN** a client asks why a large compound was rejected
- **THEN** both tools return the same failing part, actual cost and applicable limit as the editor, with bounded output and a way to inspect individual parts
