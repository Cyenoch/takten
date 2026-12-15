## ADDED Requirements

### Requirement: Visual-angle camera shake

The system SHALL support opt-in shake and impulses in visual degrees. It SHALL convert angles using display density and expected viewing distance. Measured density SHALL take precedence over estimates. Games SHALL be able to override viewing distance and device class. Existing world-unit shake and kick calls SHALL remain available.

#### Scenario: Live display calibration

- **GIVEN** a visual-angle camera with active shake on a calibrated display
- **WHEN** the player changes display density or the viewport resizes
- **THEN** the next presentation frame uses the new calibration and limits positional and rotational displacement in visual angle.

#### Scenario: Split-screen motion preferences

- **GIVEN** two visual-angle cameras with differently sized viewports and the same shake limits
- **WHEN** both receive an impulse and the player's shake strength or reduced-motion preference changes
- **THEN** each view uses its own dimensions to limit rotation, applies the current intensity, and shows a steady view when motion is disabled.

### Requirement: Viewport shake limits

The system SHALL cap angular translation relative to the viewport short side and bound the estimated viewing distance used for conversion. Roll SHALL be limited by corner displacement. Pixel-snapped translation SHALL remain on its grid within the cap.

#### Scenario: Large displays and small windows

- **GIVEN** a large display with unknown physical DPI
- **WHEN** a visual-degree kick reaches its limit in a window
- **THEN** the displayed offset respects the bounded estimate and the viewport-relative limit.
