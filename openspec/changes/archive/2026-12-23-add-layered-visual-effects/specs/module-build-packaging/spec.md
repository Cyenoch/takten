# Spec Delta

## ADDED Requirements

### Requirement: Target-specific effect delivery

Checking, preview and packaging SHALL resolve a selected composition, named recipes and file dependencies from one project snapshot. Reports SHALL include their owning packages and bytes. Purely planar builds SHALL exclude spatial effect code, model payloads and decoders. A selected effect requiring a missing capability SHALL identify the target, source and layer before publication.

#### Scenario: Shared texture and optional package

- **WHEN** a planar game with shared dust textures and an optional effect package builds twice for web and both mini-game hosts
- **THEN** identical inputs produce identical effect resources, the texture is accounted for once per physical copy, access follows the package rules and neither spatial rendering nor editor code enters the planar game

#### Scenario: A spatial effect is selected for a planar target

- **WHEN** an unused spatial composition is present and a target first selects only a planar effect, then explicitly selects the spatial one without a spatial renderer
- **THEN** the first build omits the spatial payload and the second identifies the missing capability and reference before replacing the good build

#### Scenario: Inspect a pending change without a device

- **WHEN** the editor checks a composition with a pending timing edit, a frozen build reads the saved project and a later save makes their inputs identical
- **THEN** each check identifies the matching revision and references without opening a device, and equivalent snapshots resolve the same playable content
