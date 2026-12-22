# Spec Delta

## ADDED Requirements

### Requirement: Consistent launch intent across hosts

Project builds, tests, Editor play, CLI and MCP SHALL distinguish normal project startup from an explicit target request. They SHALL resolve the same effective target, parameters and asset dependencies for equivalent requests and record both intent and effective identity. Existing project paths SHALL keep their layout semantics. A default definition SHALL support projects without a startup layout.

#### Scenario: Normal startup and a direct request share a path

- **GIVEN** Lampwright uses its cellar layout for startup and shows a title until a room is explicitly requested
- **WHEN** the Editor, CLI and MCP run the project normally and then directly request the cellar
- **THEN** all normal runs show the title, all direct runs begin in the room, and matching launches with equal build inputs, seed and steps have matching initial and step hashes.

#### Scenario: Rename a layout used by a definition

- **WHEN** an author moves a layout and updates its reference while retaining the definition ID
- **THEN** the default definition still launches with its original parameters, the content identity reflects the move, and a stale explicit file request names the missing path.

#### Scenario: Check bootstrap dependencies on a packaged target

- **WHEN** a mini-game default definition requires a layout or simulation dependency assigned to an unavailable subpackage
- **THEN** validation reports the entry and offending dependency before publishing
- **AND** a code-only startup with all required inputs available passes without loading unrelated layouts.
