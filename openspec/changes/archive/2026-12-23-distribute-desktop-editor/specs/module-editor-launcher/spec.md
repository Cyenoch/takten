## ADDED Requirements

### Requirement: Launcher navigation and project actions

The launcher SHALL keep navigation stable during list changes, accept touch and keyboard input, and respect reduced motion.

#### Scenario: Navigate between collections

- **WHEN** a user switches between all and pinned projects
- **THEN** the navigation stays in place while the selected collection changes, with no travel under reduced motion

#### Scenario: Dismiss an anchored project menu

- **WHEN** a user opens a row menu, navigates with arrow keys and presses Escape
- **THEN** the menu closes and focus returns to its button without moving the row

#### Scenario: Move the opening window

- **WHEN** a user drags the artwork, project name, progress text or empty space in the custom macOS loading window
- **THEN** the window follows the native drag and window controls and recovery buttons remain independently operable
