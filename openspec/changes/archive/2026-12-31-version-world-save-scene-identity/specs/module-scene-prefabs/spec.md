# Spec Delta

## ADDED Requirements

### Requirement: Simulation identities for persisted scene references

The scene runtime SHALL identify each distinct scene referenced by the active scene, transition targets captured in simulation state and live scene origins. The identity SHALL distinguish a definition from a direct layout and include its resolved simulation layout revision. Purely visual edits, UI declarations, preload order and unrelated scenes SHALL preserve that identity.

#### Scenario: Keep a part across a transition

- **WHEN** a persistent part from A survives entry into B and the World has a recorded request for C
- **THEN** the saved references cover A, B and C even when other subpackages were loaded first

#### Scenario: Change a layout under a stable definition

- **WHEN** the same registered mode changes a part ID, a simulation field, an entity reference or a parent in its resolved layout
- **THEN** the mode's simulation revision changes for a path, embedded data or compiled layout

#### Scenario: Replace an overlay or remove decorative geometry

- **WHEN** two Apps differ only in UI, presentation plans or the presence of a presentation World
- **THEN** equivalent simulation state produces identical saved scene identities without loading presentation assets
