# Spec Delta

## ADDED Requirements

### Requirement: Convert a seeded map preview to editable cells

A generator-backed map SHALL expose its generator, parameters, dependency identity, seed and preview extent. Direct painting SHALL be unavailable while rules own the cells. An explicit conversion SHALL replace the reviewed finite result with ordinary editable map data, preserving compatible layers, metadata and references as one undoable command.

#### Scenario: Paint a generated level

- **WHEN** an author previews a finite seeded map, converts it and paints a cell
- **THEN** the converted map matches the reviewed cells, the brush changes only its target, and undoing paint then conversion restores the exact original generator document.

#### Scenario: Prevent an incomplete conversion

- **WHEN** the requested map has no finite conversion extent, a rule is missing, a layer cannot be represented, or inputs changed since preview
- **THEN** the command reports the affected map and cause before changing any cells or history.
