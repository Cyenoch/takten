## ADDED Requirements

### Requirement: Reviewed collision placement

Accepting a collision plan SHALL create or update ordinary named collider children in one undoable edit. Refresh SHALL preserve unaffected entity identities, authored properties, unrelated siblings and instance overrides. A conflicting modification or removal with surviving references SHALL require explicit resolution. Repeating an identical acceptance SHALL produce zero changes.

#### Scenario: Refresh a shared crate

- **WHEN** two instances use the same baked parts, one overrides friction and the source changes the extent of one part
- **THEN** the preview identifies both affected occurrences, the override and existing identities survive acceptance and one undo restores the original geometry and placements

#### Scenario: Remove a referenced part

- **WHEN** a candidate would delete a manually adjusted child or strand a prefab override
- **THEN** the preview names the affected child and reference, and applying the unresolved plan leaves the document and history intact

#### Scenario: Apply twice

- **WHEN** the same accepted parts are planned again against the resulting revision
- **THEN** the second plan is empty and acceptance adds neither children nor an undo record
