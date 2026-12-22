# Spec Delta

## ADDED Requirements

### Requirement: Bounded provenance and impact queries

CLI and MCP SHALL expose the same field explanations and batch impact as the editing session. Results SHALL include the inspected revision, stable locators, deterministic order, completeness and continuation when more data exists. A budget-limited scan SHALL identify partial totals. Stale continuation SHALL require a fresh query.

#### Scenario: Page through many occurrences

- **WHEN** an agent requests two occurrences per page across a nested prefab graph and reads every page at one revision
- **THEN** each affected occurrence appears once in stable order and the completed totals agree with the Inspector.
- **AND** after a source edit an earlier continuation returns a stale result without mixing revisions.

#### Scenario: Stop a costly inspection

- **WHEN** a caller cancels or exhausts its work budget before scanning every dependent
- **THEN** the result distinguishes incomplete work from zero matches, releases temporary state and leaves content and undo history intact.
