# Spec Delta

## ADDED Requirements

### Requirement: Field ownership at every content boundary

Each registered field SHALL have an authored initial value, system-owned state or a derived value as its role. Only authored fields SHALL accept direct persistent values. System-owned and derived fields SHALL remain inspectable at runtime. A step-only debug permission SHALL grant no source write access. An owner-defined coupled edit SHALL recompute dependent fields from the validated input.

#### Scenario: Reject state writes through alternate paths

- **GIVEN** Lampwright registers `Lamp.lit` as system state
- **WHEN** an author supplies it via entity creation, component addition, field edit, preset, prefab override, paste, document replacement, direct file import or promotion
- **THEN** each attempt identifies the source, entity or preset, component, field and ownership rule, and a batch containing it changes neither content nor history.

#### Scenario: Distinguish a debug override from persistent data

- **WHEN** a paused attempt overrides an explicitly debug-writable state value and requests promotion alongside a valid position edit
- **THEN** only the sandbox accepts the override, the mixed promotion fails atomically, and a separate promotion of the position succeeds as one edit.

#### Scenario: Preserve legitimate coupled values

- **WHEN** a user changes a points list with a declared item count or tries to supply a contradictory count independently
- **THEN** the supported list operation produces the correct count and round-trips, while the contradictory input is rejected at the count field.

### Requirement: Explicit migration of stored runtime fields

Validation SHALL apply registered version migrations to old components and partial overrides before checking permissions and before omitting default values. It SHALL report any remaining forbidden assignment, including an explicit default. Inspection SHALL preserve original bytes until an authorized save. Compiling invalid data SHALL fail.

#### Scenario: Load an existing project with mixed versions

- **WHEN** an old scene contains a migrated initial setting and a prefab override still supplies a system-owned default without a valid migration
- **THEN** the scene's intended initial behavior survives, the prefab reports its field and required migration, and validation leaves both source files intact.
