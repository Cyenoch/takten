# Spec Delta

## ADDED Requirements

### Requirement: Map object bindings to scene instances

Authors SHALL bind source object kinds to prefab variants, typed component initial values, trigger regions, spawn points and cross-region references. Compilation SHALL resolve stable identities before linking and reject ambiguous, invalid or system-owned destinations.

#### Scenario: Connect a key and a gate

- **WHEN** a Tiled chest names a switch in another region or an LDtk spawn points to a destination entity and source order changes
- **THEN** each instance keeps its authored identity, converted units, local overrides and one valid link after reload

#### Scenario: Review a broken reference

- **WHEN** a referenced object disappears or a property targets a derived field
- **THEN** the preview names the object, property, prefab field and affected links and keeps the previous playable scene intact
