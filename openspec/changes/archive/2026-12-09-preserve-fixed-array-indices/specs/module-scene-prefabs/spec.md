## ADDED Requirements

### Requirement: Positional fixed-array entries

Scene and prefab compilation SHALL interpret `slot-N` as a zero-based fixed-array slot and `pNx` or `pNy` as the X or Y slot of zero-based point N. Omitted slots SHALL use the declared element default. A list with ordinary item IDs SHALL keep its lexical item order. The compiler MUST report conflicting slots, positions beyond capacity, and mixtures of ordinary IDs and positional keys at the affected field.

#### Scenario: Save and build a line with omitted zero coordinates

- **GIVEN** a line whose document omits a default coordinate before a later point
- **WHEN** a designer edits and saves the document and the prefab is compiled
- **THEN** all written coordinates retain their slots and the omitted coordinate uses the element default.

#### Scenario: Edit a sparse point list

- **GIVEN** a line with a sparse list of positional coordinates
- **WHEN** a designer uses a viewport handle to move a point
- **THEN** the handle is at the authored point and the edit updates the selected point with other points in their existing slots.
