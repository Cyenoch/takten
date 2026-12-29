# Spec Delta

## ADDED Requirements

### Requirement: Capacity rejection before standalone scene allocation

When a compiled scene needs more entity slots or declared sparse rows than its World has available, `spawnScene` SHALL reject the whole instance before allocating the first entity. A successful spawn SHALL retain stable part order, ownership and references.

#### Scenario: Insufficient entity slots

- **GIVEN** a caller-owned two-part instance in a three-slot World
- **WHEN** the caller tries to spawn another copy
- **THEN** the operation throws `CAPACITY_EXCEEDED`, both existing parts keep their IDs and state, the snapshot bytes and restore count are unchanged and the next spawn receives the same ID as in a World that skipped the attempt

#### Scenario: Sparse rows run out before slots

- **WHEN** the World has enough entity slots for a scene but too few rows for a component shared by several parts
- **THEN** the operation identifies the component and fires no add listeners
- **AND** after the caller frees enough rows the complete scene spawns in stable order
