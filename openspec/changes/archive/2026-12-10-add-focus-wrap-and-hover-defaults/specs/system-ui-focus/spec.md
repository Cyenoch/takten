## ADDED Requirements

### Requirement: Focus wrap default

`UiOptions.wrapFocus` SHALL set whether focus navigation past the last control leads back to the first, for the screen with no scope open and for scopes and seats that do not set `wrapFocus`. A scope that sets `wrapFocus` SHALL keep its own setting. The default SHALL be false.

#### Scenario: A screen without a scope wraps

- **GIVEN** `wrapFocus` is true and no scope is open
- **WHEN** the player moves up from the first control in a column
- **THEN** the focus goes to the last control of that column.

#### Scenario: A scope turns wrap off

- **GIVEN** `wrapFocus` is true
- **WHEN** a scope opened with `wrapFocus: false` has its last control focused and the player moves past it
- **THEN** the focus stays on that control.

### Requirement: Focus on hover

With `UiOptions.focusOnHover`, a mouse moving onto a focusable control in the open scope SHALL move the focus to it without scrolling, so keyboard and gamepad navigation continue from it. A control that appears under a resting mouse SHALL NOT take the focus. Without the option, the mouse SHALL leave the focus unchanged.

#### Scenario: Keys continue from the hovered control

- **GIVEN** `focusOnHover` is true and the first of three stacked controls has the focus
- **WHEN** the mouse moves onto the second control and the player then presses down
- **THEN** the focus moves to the third control.
