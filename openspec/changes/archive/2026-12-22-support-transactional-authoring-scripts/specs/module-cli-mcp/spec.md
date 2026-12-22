# Spec Delta

## ADDED Requirements

### Requirement: Preview and apply a typed authoring script

A trusted project-local TypeScript authoring script SHALL receive a read-only project view and explicit inputs and return a batch typed from the registered commands. Editor, CLI and MCP SHALL expose the same plan, diagnostics and conditional apply. Apply SHALL submit exactly the reviewed commands once, as one undoable transaction. An empty result SHALL be a no-op.

#### Scenario: Place a group of reusable objects

- **WHEN** an author previews a script that places twelve prefab instances and connects references, then applies that plan
- **THEN** preview shows the intended targets and operations with no writes, apply produces the reviewed placements and references, and one undo restores the previous documents.

#### Scenario: A plan becomes invalid

- **WHEN** a script throws, an operation fails validation, an execution exceeds its budget, or a script input changes before apply
- **THEN** the tool reports the script and failing operation or changed input, commits nothing and releases the materialized view.

#### Scenario: Respect project trust and script location

- **WHEN** a tool receives an untrusted project, inline executable text, or a script path resolving outside the approved project
- **THEN** the script cannot start and no authoring command is submitted.
