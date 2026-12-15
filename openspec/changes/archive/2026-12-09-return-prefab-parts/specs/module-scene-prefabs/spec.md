## ADDED Requirements

### Requirement: Runtime prefab part identity

`spawnPrefab` SHALL return the root entity ID and a map from every resolved stable prefab part ID to the corresponding runtime entity ID. Generated prefab types SHALL constrain map lookups to the prefab's resolved part IDs.

#### Scenario: Address nested and tag-only parts

- **GIVEN** a typed prefab with a nested prefab that has a tag-only part
- **WHEN** code spawns the prefab and flushes the World
- **THEN** the root and nested part IDs address the entities of that instance, including the tag-only part, and TypeScript rejects lookups of unknown stable IDs.
