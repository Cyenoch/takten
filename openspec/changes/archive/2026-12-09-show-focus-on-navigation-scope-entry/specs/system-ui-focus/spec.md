## ADDED Requirements

### Requirement: Initial focus visibility by input device

A focus scope SHALL show the initial focus when opened for keyboard or gamepad navigation. A pointer-driven scope SHALL keep the initial focus hidden until navigation input. Pointer use SHALL hide focus for the controller that owns the pointer.

#### Scenario: A menu opens before any input

- **WHEN** the first global focus scope settles before the player uses an input device
- **THEN** the initial focus is visible on desktop and hidden when the platform reports touch as the primary pointer.

#### Scenario: Controller takes a seat in a new screen

- **GIVEN** a seat is assigned to gamepad navigation
- **WHEN** its focus scope opens with a focusable control
- **THEN** the initial focus is visible as soon as layout settles and can trigger its tooltip without another input.

#### Scenario: A gamepad seat opens a global menu

- **GIVEN** a mouse press was the last input in a local multiplayer screen
- **WHEN** a gamepad seat opens a global focus scope with a controller shortcut
- **THEN** the global scope shows its initial focus as soon as layout settles.

#### Scenario: Mouse opens a screen

- **GIVEN** a screen opens from a mouse press
- **WHEN** its focus scope settles and the player later navigates with the keyboard
- **THEN** the initial focus stays hidden until the keyboard navigation reveals focus.
