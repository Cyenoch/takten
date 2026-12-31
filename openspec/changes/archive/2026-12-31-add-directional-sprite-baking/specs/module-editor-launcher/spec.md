# Spec Delta

## ADDED Requirements

### Requirement: Inspect a baked frame in Animate

Authors SHALL be able to switch between the selected pose and its game-size sprite inside the shared animation workspace. Direction, sample time, subject, zoom and comparison framing SHALL persist through inspection, source edits and undo. The workspace SHALL use the existing timeline, inspector fields and folding controls.

#### Scenario: Investigate a one-frame jump

- **WHEN** an artist selects the worst sample in a planted interval
- **THEN** the source pose, sprite, timeline and contact readout point to that sample and direction
- **AND** the artist can inspect the target and ancestor tracks, test an edit, compare against the previous generation and undo at that sample

#### Scenario: Inspect a narrow workspace

- **WHEN** the artist changes direction, focuses a field or opens contact details in either editor density
- **THEN** controls remain reachable, the subject retains its projection, and the artist can return to the same scene placement
- **AND** closing the view cancels its work and discards late results

### Requirement: Author contact evidence

The workspace SHALL let the artist confirm or correct socket, support and planted intervals for each contact. It SHALL distinguish measured evidence from a suggested adjustment and require explicit acceptance for any source edit.

#### Scenario: Transfer weight and lift off

- **WHEN** a heel rolls to the toe while another foot is planted across the loop boundary
- **THEN** each contact has its own editable interval and worst sample, and airborne samples are excluded

#### Scenario: Inspect an object without feet

- **WHEN** an artist bakes a chest opening or a flying actor without a planted interval
- **THEN** the artist can inspect silhouettes, attachments and timing and export the frames without a stride estimate
