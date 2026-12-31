# Spec Delta

## ADDED Requirements

### Requirement: Review spatial collider placements together

Authors SHALL be able to preview and accept a set of spatial collision recipes against one project revision. The result SHALL account for their combined effect on the resolved documents, apply all accepted changes together and preserve the single-placement identity and override rules.

#### Scenario: Refresh two recipes in one prefab

- **WHEN** two recipes update distinct parts of a shared prefab and one occurrence overrides friction
- **THEN** preview shows the combined placement changes and affected occurrences, acceptance preserves the override and unrelated children, and one undo restores both recipes and the previous geometry
- **AND** reviewing the accepted state again proposes zero writes

#### Scenario: Two proposed writes conflict

- **WHEN** two recipes claim the same child or a proposed removal would break an override
- **THEN** review identifies the responsible recipes and affected location, and the unresolved set writes nothing
