# Spec Delta

## ADDED Requirements

### Requirement: Distinct scene definitions and layout targets

A launch target SHALL identify either a registered scene definition by ID with validated serializable parameters or a layout by project-relative path. Definitions MAY omit the layout or share one. Entering by definition SHALL apply its layout once and run the matching lifecycle. An explicit layout target SHALL instantiate the layout and its declared overlays without selecting a definition by file association.

#### Scenario: Select between two modes on the same layout

- **GIVEN** Battle and Training share the room layout and declare different screens and entry effects
- **WHEN** a user asks to play from the layout without choosing among the advertised modes
- **THEN** the selector offers both definitions and layout-only play, and a noninteractive ambiguous request returns those choices without launching.
- **WHEN** the user selects Training
- **THEN** Training receives its parameters, its screen mounts, and the room entities and entry effects appear exactly once.

#### Scenario: Run without a layout or without a definition

- **WHEN** a code-only title scene launches and then transitions to an explicit room layout
- **THEN** the title runs its hooks without a placeholder file, its scope closes once on transition, and the room loads without invoking either associated mode.

#### Scenario: Restore across shared-layout modes

- **WHEN** a recorded transition changes Battle to Training on the same layout and playback seeks to either side
- **THEN** the intended definition, parameters, screen, overlays and scoped resources follow the restored state, persistent entities survive, and restore repeats no gameplay entry or leave effects.

### Requirement: Validate externally selected scene targets

The system SHALL reject missing or duplicate definition identities, ambiguous runtime identifiers, unavailable layouts and invalid parameters before activating a target. Diagnostics SHALL identify the requested target and offending declaration or parameter path. A failed selection SHALL preserve the active scene.

#### Scenario: Reject invalid parameters and registration

- **WHEN** two definitions claim the same identity, a referenced file is absent or a direct request supplies an invalid difficulty
- **THEN** the corresponding error identifies both registrations, the missing path or the difficulty field respectively, with no partial entry or disposal of the active scene.
