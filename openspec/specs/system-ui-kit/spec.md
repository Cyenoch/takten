# system-ui-kit Specification

## Purpose

`@takten/ui-kit` provides the built-in retained UI component library on top of the public `@takten/ui` and `@takten/ui/compose` APIs, including themed controls, anchored overlays (`Positioner`, `Arrow`, `Tooltip`, `RichTooltip`, `Popover`, `Menu`, `Select`), tooltip groups, and HUD/touch widgets.

## Requirements

### Requirement: Component library on the public base API

The engine SHALL provide its built-in UI components in `@takten/ui-kit`. The kit SHALL import `@takten/ui` only through its public entries (`@takten/ui` and `@takten/ui/compose`) and SHALL NOT read input bindings or devices except through the base, and `@takten/ui` SHALL NOT export themed components or import the kit. The kit SHALL run on every game target without Bun APIs, `node:*` or Effect in per-frame paths.

#### Scenario: Kit sources only use public base entries

- **GIVEN** the kit's source files
- **WHEN** the repository lint runs
- **THEN** an import of `@takten/ui/src/*` or a relative path into `packages/features/ui` fails the lint with the file and import named

#### Scenario: Base exports no themed components

- **GIVEN** the public exports of `@takten/ui`
- **WHEN** a test lists them
- **THEN** none of `Button`, `Tooltip`, `Popover`, `Select`, `Slider`, `Tabs` or `Toasts` is among them, and the same names are exported by `@takten/ui-kit`

### Requirement: Anchored placement

Tooltips, popovers, menus and selects SHALL be placed by one solver that tries the preferred side, then the opposite side, then the perpendicular sides, and shifts only along the anchor's edge. A popup SHALL never cover its anchor, SHALL stay inside its seat's safe region minus host-obscured areas, and SHALL NOT overlap other popups, their anchors or any seat's focused node. It SHALL keep its side while that side fits, and placement SHALL NOT lay out unrelated trees.

#### Scenario: Flip to the opposite side

- **GIVEN** a tooltip preferring `top` on a button 10 units below the safe area's top edge
- **WHEN** it opens
- **THEN** it is placed below the button, its state reports side `bottom`, and it does not overlap the button

#### Scenario: Shift along the edge near a corner

- **GIVEN** a popover with side `bottom` and align `start` on an anchor whose left edge is 4 units from the right edge of the safe area
- **WHEN** it opens
- **THEN** it stays below the anchor and is shifted left until its right edge is at the boundary padding, and its arrow still points at the anchor

#### Scenario: Stable side while the anchor moves

- **GIVEN** a tooltip placed on the right of a world-anchored label that drifts by one unit per frame while both sides fit
- **WHEN** 120 frames run
- **THEN** the tooltip's side stays `right` in every frame and no layout pass runs for other trees

#### Scenario: Host-obscured area is avoided

- **GIVEN** a host-obscured rect at the top right of the viewport and a popover whose preferred placement overlaps it
- **WHEN** it opens
- **THEN** it is shifted along the edge or moved to another side so that it overlaps neither the obscured rect nor its anchor

### Requirement: Placement fallbacks

When no candidate fits at the measured size, an interactive popup SHALL constrain its size to the side with the most room and scroll its content, or SHALL NOT open and SHALL NOT take input when that room cannot hold one item, and a non-interactive tip SHALL wrap, then dock to the far edge of the seat boundary from its anchor, and otherwise be hidden without holding input and with one structured warning naming its anchor.

#### Scenario: Four seats, long translation, narrow viewport

- **GIVEN** a 360×640 viewport split into four seat columns, each seat focused on a list row with a tooltip whose localized text is three times the English length
- **WHEN** all four tooltips open in the same frame
- **THEN** each is inside its own seat column, none covers its focused row, no two tooltips overlap, and each is either wrapped beside its row, docked in its column, or hidden with a warning

#### Scenario: Interactive popup that does not fit scrolls

- **GIVEN** a select with 40 options anchored in the middle of a 640-unit-tall viewport
- **WHEN** it opens and the seat moves focus to the last option
- **THEN** the menu does not cover the select, its height equals the room on the chosen side, and the focused option is scrolled into view

#### Scenario: Menu with no room for one item does not open

- **GIVEN** a menu trigger whose seat region leaves less room on every side than the height of one menu item
- **WHEN** the seat presses confirm on the trigger
- **THEN** no menu is shown, the seat's focus stays on the trigger and its input still moves focus, the trigger plays reject feedback and one warning names the trigger

#### Scenario: An earlier menu does not cover a later seat's focus

- **GIVEN** seat 0 opens a menu whose preferred placement covers the row seat 1 has focused
- **WHEN** both are placed in the same frame
- **THEN** the menu is placed on another side or constrained so that it does not overlap seat 1's focused row

### Requirement: Lost anchors

When its anchor is disposed or clipped out of view, an interactive popup SHALL close and release its seat's input, and a tip SHALL hide.

#### Scenario: Anchor scrolled out of view

- **GIVEN** an interactive popup open on a row inside a scroll list and a tooltip open on another row
- **WHEN** the list scrolls so both anchor rows are clipped out of view
- **THEN** the interactive popup closes and its seat's focus returns to where it was before the popup opened, and the tooltip is hidden

### Requirement: Seat-owned layers

Menus, popovers and selects anchored in a seat SHALL take only that seat's keys, gamepad and pointer region while other seats keep navigating. Back SHALL close the top layer of that seat and restore its previous focus, and a press outside SHALL dismiss only popups of the seat that pressed.

#### Scenario: One seat's menu does not stop another seat

- **GIVEN** two seats with focus channels on one screen and seat 0 opens a menu
- **WHEN** seat 1 presses down on its gamepad and seat 0 presses Back
- **THEN** seat 1's focus moves to the next control in its column, seat 0's menu closes and seat 0's focus returns to the control that opened it

#### Scenario: Press by another seat keeps the popover open

- **GIVEN** a popover owned by seat 0 and seat 1's pointer region elsewhere on the screen
- **WHEN** seat 1 taps inside its own region
- **THEN** seat 0's popover stays open

### Requirement: Tooltips and rich content

A tooltip SHALL open on pointer rest, on a seat's visible focus inside its trigger, and on touch hold, and SHALL follow each seat's own focus. `RichTooltip` SHALL accept rich text markup and an optional `compare` card (with `compareSummary` and `compareExpanded`) placed stacked, side by side, or collapsed according to available space. A tooltip group SHALL open a neighbour without delay while one of its tips is open, and a visibility toggle SHALL hide and show focus-triggered tips of a group.

#### Scenario: Focus-triggered tip per seat with compare card

- **GIVEN** a shop where seats 0 and 1 focus different items, each with a `RichTooltip` that has a `compare` card
- **WHEN** both focus changes settle
- **THEN** each seat sees one tooltip at its own focused item with its compare arrangement, and moving seat 1's focus moves only seat 1's tooltip
