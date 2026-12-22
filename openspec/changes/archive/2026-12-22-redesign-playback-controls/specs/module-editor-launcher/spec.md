# Spec Delta

## ADDED Requirements

### Requirement: Keep authoring previews silent

Scene and UI previews SHALL run game startup and presentation without opening game music tracks. Only a running Play session may output game music.

#### Scenario: Return to editing after Play

- **WHEN** a project requests music on startup, the author opens the scene, starts Play, pauses, resumes and stops
- **THEN** music is audible only during running playback and the underlying preview stays silent throughout.

### Requirement: Inspect recorded activity on a shared time scale

The viewport SHALL align scene intervals, recorded input, event markers and the displayed step on a labelled ruler. Users SHALL be able to magnify a region, pan and fit the full recording without changing simulation state. Sparse recordings SHALL show gaps truthfully.

#### Scenario: Locate an input before a fault

- **WHEN** a user zooms around a recorded input, scrolls to a nearby failure and selects its marker
- **THEN** input durations and scene changes remain aligned with the playhead, the marker seeks to the restored step, and fitting restores the full view without changing the selected step.

### Requirement: Viewport playback controls

The Editor SHALL place the timeline, step and endpoint navigation, play or pause, speed and an explicitly labelled takeover action together below the game viewport. The top-level play controls SHALL handle start, stop and restart. The Inspector SHALL identify initial or step edit scope beside editable fields. Display settings, file actions and service diagnostics SHALL remain reachable in their respective menus or panels.

#### Scenario: Find a safe way to watch or take control

- **WHEN** a user pauses at 153, navigates to 49 and plays through the remainder
- **THEN** the controls distinguish a single step from a jump to an endpoint, the play action preserves the recording, and taking control requires its own visible action identifying the retained original.
- **AND** an active attempt offers a direct return to that original.

#### Scenario: Find a less frequent operation

- **WHEN** an author changes edit scope, changes viewport fit, exports or imports a recording, or inspects network activity
- **THEN** the Inspector, display menu, recording menu and sandbox panel respectively expose the operation while playback controls retain their positions.

### Requirement: Truthful playback state and recovery

The viewport SHALL present one localized state reflecting live play, live pause, history pause, recorded playback, attempt, seek, service wait, divergence or fault. It SHALL distinguish the requested position from the displayed one. Actions and explanations SHALL reflect the current permitted operations, source and recoverable state. Failure details SHALL be available on demand.

#### Scenario: Seek during playback

- **WHEN** the displayed step is 153 and a jump to 8 is still pending
- **THEN** the requested marker can move to 8 while the displayed step and elapsed time agree with the drawn state and recorded step rate, and they converge at settlement.

#### Scenario: Show actionable recovery

- **WHEN** a sandbox timeout, an imported divergence without a tail or a paused draw failure occurs
- **THEN** the primary message identifies the affected position and available recovery without raw stack traces or machine paths, details remain accessible and no action promises a nonexistent live frame.
- **AND** while controls are unavailable the speed selector, timeline, buttons, menu and shortcuts each reflect their actual permissions.

### Requirement: Keyboard and assistive playback navigation

F9 and timeline-focused Space SHALL invoke the same safe play or pause action. Focused timeline arrows SHALL move one step, modified arrows ten and Home and End to the retained endpoints. Keyboard focus, native control activation, game input, text composition and modal ownership SHALL be respected. The timeline SHALL expose an accessible name, bounds, value, readable time and visible focus.

#### Scenario: Move without activating another command

- **WHEN** a user steps with the pointer, focuses the timeline and presses Space or F9 in history
- **THEN** playback toggles once without repeating the step, initiating a download, taking control or delivering game input.

#### Scenario: Preserve focus ownership

- **WHEN** focus is in a text field, native button, selector, modal or game input capture
- **THEN** ordinary input belongs to that owner, a single keystroke cannot trigger both owners, and a keyboard user can leave capture and reach the playback controls.

#### Scenario: Navigate an offset recording

- **WHEN** a keyboard or screen reader user navigates the retained range 40 through 153 using Home, arrows, ten-step movement and End
- **THEN** the announced position, bounds and time match the displayed step, endpoint actions clamp and disabled controls convey the reason.

### Requirement: Usable playback layouts at constrained widths

The Editor SHALL adapt to the actual viewport width. Primary actions, state, cursor and navigation SHALL remain usable with side panels open, long localized labels and a narrow viewport. Compact layouts SHALL collapse secondary actions deliberately and prevent clipping, orphaned labels, overlapping hit targets and movement of the game when a status changes.

#### Scenario: Resize with the Inspector open

- **WHEN** English and Simplified Chinese layouts are viewed at 1440 by 900 and 1024 by 720, then the viewport is narrowed to 390 CSS pixels
- **THEN** primary controls and time remain readable and reachable, secondary actions remain accessible, and a scene label cannot wrap into a row of its own.
- **AND** waiting, failure and attempt states introduce no accidental row or viewport shift.

#### Scenario: Select close markers

- **WHEN** several events share a small timeline interval
- **THEN** the user can select each event by pointer or keyboard without accidentally dragging the playhead, and the selected destination remains discernible without color alone.
