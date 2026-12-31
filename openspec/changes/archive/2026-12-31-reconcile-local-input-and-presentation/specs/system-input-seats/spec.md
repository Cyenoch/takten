# Spec Delta

## ADDED Requirements

### Requirement: Non-consuming local action preview

After UI routing, a local seat SHALL expose its pending mapped actions for display, including button edges, analog triggers, sticks and touch releases. Repeated previews SHALL preserve pending edges, step history and recorded bytes. The next eligible fixed sample SHALL consume each pending edge once and associate it with any matching preview.

#### Scenario: Tap between steps

- **WHEN** a press and release occur between steps, two frames preview them, and a later frame runs two steps
- **THEN** both previews identify the same pending tap, the first eligible sample contains both edges exactly once and the other sample reports no repeated tap
- **AND** step bytes, layout signature and history match a run without preview

#### Scenario: Route analog and spatial actions

- **WHEN** a player crosses a trigger threshold, moves a stick and releases a touch over a published spatial view while another seat has a captured contact
- **THEN** preview and sample use the same bindings, dead zones and routed release, the captured action stays absent and only the eligible seat can start feedback

#### Scenario: Suppress and rearm

- **WHEN** a menu takes focus, the host cancels a gesture, a controller disconnects or the app resumes after being hidden with a held trigger
- **THEN** pending gameplay previews cancel, suppressed commands are neutral and no held action fires on return before release or recentering
- **AND** a fresh action after rearming reaches the next eligible sample

#### Scenario: Catch up after a slow frame

- **WHEN** the game owes several older steps when a fresh device edge becomes available
- **THEN** older steps retain their earlier intent, the eligible step receives the edge once and a scrub or replay reads only recorded input
