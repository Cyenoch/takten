## MODIFIED Requirements

### Requirement: Retained layout and world anchors

The system SHALL support flex and grid layout, virtualized scrolling, paging and clipping, and the primitives that themed controls build on; the themed controls themselves are owned by `@takten/ui-kit`. Invalidate layout by dependency. Update entity anchors and off-screen indicators during camera movement without relaying out unrelated trees.

#### Scenario: Retained layout and world anchors

- **WHEN** a test will run the same HUD on notched and rectangular displays
- **THEN** Controls avoid reserved regions, off-screen markers clamp correctly and anchored labels follow the camera without unrelated layout work.

## ADDED Requirements

### Requirement: Component authoring entry

The system SHALL expose the operations that component libraries need and game code does not through a separate `@takten/ui/compose` entry: placing a node without restyling it, running code once per frame after sizes are known, joining host clearance, testing ancestry, and reading a node's rect clipped by its clipping ancestors.

#### Scenario: Placement without layout

- **GIVEN** a node placed through `@takten/ui/compose` in a per-frame placement callback
- **WHEN** its position changes every frame for 60 frames
- **THEN** it is drawn at each new position and no layout pass runs for other nodes

#### Scenario: Clipped rect of a scrolled-out node

- **GIVEN** a row inside a scroll container scrolled so the row is fully outside the container
- **WHEN** its clipped rect is read
- **THEN** the rect is empty

### Requirement: Seat-aware dismissal

With focus channels, a press SHALL belong to the seat whose pointer region holds it, and SHALL close only the dismissables owned by that seat (the seat of the dismissable's node or of its anchor) and those owned by no seat. A press that no pointer region holds SHALL close every dismissable outside of which it lands, as without channels. A press inside an open dismissable of any seat SHALL close nothing below it.

#### Scenario: Another seat's press keeps a popover open

- **GIVEN** two seats with pointer regions on the left and right halves, a popover of the left seat, and a dismissable of no seat
- **WHEN** the right seat taps a control in its half, then the left seat taps empty space in its half
- **THEN** the first tap presses the control and closes only the dismissable of no seat, and the second tap closes the left seat's popover

#### Scenario: A press of no seat closes every seat's popover

- **GIVEN** two seats whose pointer regions cover only part of the screen, each with an open popover
- **WHEN** a pointer presses neutral space outside both regions and outside every seat's nodes
- **THEN** both popovers close

#### Scenario: The owner's press on its blocked base

- **GIVEN** a seat with a popup open in the overlay layer on a seat-owned scope
- **WHEN** that seat presses a control of its own base panel behind the popup
- **THEN** the popup closes and the control does not react

#### Scenario: A mouse of no seat on a seat's panel

- **GIVEN** two seats without pointer regions and an open popover of the second seat
- **WHEN** the mouse presses a control in the first seat's panel
- **THEN** the control reacts and the second seat's popover closes

#### Scenario: A press inside another seat's popover

- **GIVEN** a popover of the right seat that reaches into the left seat's region, and an older popover of the left seat
- **WHEN** the left seat presses inside the right seat's popover
- **THEN** neither popover closes
