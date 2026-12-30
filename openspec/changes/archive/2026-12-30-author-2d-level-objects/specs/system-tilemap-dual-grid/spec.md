# Spec Delta

## ADDED Requirements

### Requirement: Reversible object painting and seeded scattering

Map tools SHALL preview multi-selection replacement, variant choice and seeded scattering against placement constraints. One accepted gesture SHALL keep manual edits and valid links during regeneration and undo.

#### Scenario: Scatter, replace and regenerate

- **WHEN** an author scatters chests outside a spawn zone, moves one manually and replaces a selected group with a compatible variant
- **THEN** the same seed repeats the placements without duplicates, the moved chest and links survive and one undo restores the selected group

#### Scenario: Race a batch operation

- **WHEN** an external reimport changes the target selection after preview
- **THEN** the entire stale batch is rejected with affected object identities and a fresh preview is available
