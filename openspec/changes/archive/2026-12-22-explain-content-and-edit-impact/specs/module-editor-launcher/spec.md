# Spec Delta

## ADDED Requirements

### Requirement: Inspect and edit an inherited field in context

The Inspector SHALL show whether a selected field is local, inherited, overridden or read-only. It SHALL offer applicable actions to edit locally, navigate to the source, revert or apply to a prefab, and preview the scope of a shared edit before committing it. The selection SHALL survive a cancelled preview.

#### Scenario: Choose between local and shared changes

- **WHEN** an author selects the range of one lamp, previews a shared edit and cancels, then sets an instance override
- **THEN** the preview shows changed and protected occurrences, cancellation retains the selected lamp, and only that lamp is changed by the local edit.

#### Scenario: Refresh a stale preview

- **WHEN** a second client changes a dependent between preview and apply
- **THEN** the Inspector shows that the result needs refreshing, offers the updated effect and preserves the user's proposed value without applying it to stale targets.
