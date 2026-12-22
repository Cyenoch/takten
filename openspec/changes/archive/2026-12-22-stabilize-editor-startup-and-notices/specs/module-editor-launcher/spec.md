## ADDED Requirements

### Requirement: Continuous project startup

The Editor SHALL maintain a consistent loading surface across the native service handoff and editor initialization. It SHALL identify the project, support reduced motion and yield promptly to the workspace or a visible failure.

#### Scenario: Editor scripts are slow

- **WHEN** the service is ready while the workspace still needs project data
- **THEN** a compact loading window stays visible and the desktop workspace stays hidden until content or an actionable error appears, unless the user explicitly requests the workspace.

#### Scenario: Scene textures determine the initial zoom

- **WHEN** the default scene is still loading assets that affect the camera fit
- **THEN** the hidden editor completes the initial fit and draws the scene before requesting display, even if the host suspends animation frames.

#### Scenario: The user closes the loading window

- **WHEN** the user closes the loading window while the service starts or the hidden workspace initializes
- **THEN** startup releases the service and both windows without persisting the temporary frame.

#### Scenario: The user changes focus during startup

- **WHEN** the loading window is minimized or loses focus before the workspace is ready
- **THEN** the workspace preserves that state without taking focus from another project.

### Requirement: Stable workspace during project updates

Build failures, stale code, pending reloads and content failures SHALL leave the workspace geometry unchanged. Actions and detailed diagnostics SHALL remain reachable.

#### Scenario: The engine changes during a session

- **WHEN** a restart-required error with multiple file paths arrives and later clears
- **THEN** the user can inspect it and the toolbar, scene and playhead keep their positions throughout.
