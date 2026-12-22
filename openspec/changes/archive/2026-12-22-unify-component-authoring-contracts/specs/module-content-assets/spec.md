# Spec Delta

## ADDED Requirements

### Requirement: Deterministic field metadata composition

The registry SHALL combine inline and explicit metadata for the same definition per field and property. Missing properties SHALL preserve earlier declarations, equal constraints SHALL coalesce, and contradictory constraints or ownership SHALL fail with both sources. Explicit display hints SHALL take precedence for the same property and locale. Visibility SHALL be independent of field ownership.

#### Scenario: Enrich discovered metadata

- **GIVEN** a component declares a speed range of 1 through 50 inline
- **WHEN** explicit registration supplies only a unit of px/s and a localized title, in either discovery order
- **THEN** the effective field has the title, unit and both limits, and 51 is rejected by every authoring path.

#### Scenario: Resolve conflicts before generating schemas

- **WHEN** two sources declare different limits for the same bound, incompatible ownership, or a merged minimum above the maximum
- **THEN** loading fails with the component, field, conflicting values and source locations before replacing any catalog or generated type.

#### Scenario: Hide an editable value

- **WHEN** a project hides a field from ordinary display while allowing its initial value to be authored
- **THEN** the normal Inspector omits the field, a valid explicit edit round-trips, and changing visibility alone preserves Arena layout, snapshot bytes and state hashes.
