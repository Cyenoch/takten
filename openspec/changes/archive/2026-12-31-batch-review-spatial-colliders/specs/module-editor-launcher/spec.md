# Spec Delta

## ADDED Requirements

### Requirement: Inspect a selection of spatial collision recipes

The editor SHALL offer a combined review for selected spatial collision recipes. Authors SHALL be able to inspect each recipe's geometry, destination and conflicts, adjust its placement inputs and accept the resulting set as one history entry.

#### Scenario: Correct one recipe before applying

- **WHEN** an author selects two placed recipes and one new recipe, sets its destination and resolves a renamed part using the existing remap operation
- **THEN** the updated review shows the affected bodies and the resulting geometry for each selection before any document changes
- **AND** dismissing the review leaves the original placements intact and accepting it once produces one undoable change
