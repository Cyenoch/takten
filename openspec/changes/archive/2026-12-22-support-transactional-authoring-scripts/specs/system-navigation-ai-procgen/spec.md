# Spec Delta

## ADDED Requirements

### Requirement: Repeatable one-time generation with protected authored values

One-time generation SHALL produce ordinary editable content from declared inputs, stable output keys and a seed. Repeating placement SHALL preserve existing authored values and unrelated objects by default, report conflicting keys and require an explicit reviewed replacement to overwrite occupied targets. Identical output SHALL create no duplicate or undo entry.

#### Scenario: Regenerate after a manual adjustment

- **WHEN** an author places twelve lights, adjusts one in the Inspector, adds a separate decoration and repeats the same placement
- **THEN** eleven matching lights are skipped, the edited light is reported and preserved, the decoration persists, and the operation creates no additional history.

#### Scenario: Replace selected targets only

- **WHEN** an author explicitly selects one changed target for replacement and previews and commits the batch
- **THEN** that target receives the generated values, untouched objects retain their stable references, and undo restores the manual adjustment.

#### Scenario: Repeat seeded generation across hosts

- **WHEN** a project generates the same bounded tile region with identical constraints, protected cells and seed in Editor and CLI
- **THEN** both produce identical canonical cells or matching constraint diagnostics, and an unsatisfiable plan leaves the original map intact.
