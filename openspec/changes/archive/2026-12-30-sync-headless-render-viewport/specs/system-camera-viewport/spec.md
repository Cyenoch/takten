# Spec Delta

## ADDED Requirements

### Requirement: Headless viewport ownership

With a supplied viewport-capable platform, headless rendering SHALL initialize from the logical dimensions and requested pixel ratio, observe resizes for the app lifetime and apply the default display density cap of 2. An explicit size SHALL take priority over host changes. A renderer with neither source SHALL start at 1280 × 720 with pixel ratio 1.

#### Scenario: Resize before the first simulation step

- **WHEN** a 400 × 800 host at 3× changes to 512 × 1024 at 1.5× before a half-step frame
- **THEN** the initial effective ratio is 2, the resized surface uses 1.5, and the frame projects the default camera center to (256, 512) while the simulation remains at step zero

#### Scenario: Hide and restore a canvas

- **WHEN** a displayed surface shrinks to zero, is presented, then receives a new visible size
- **THEN** the previous displayed view remains available until the next visible frame publishes the resized mapping

#### Scenario: Isolate fixed and disposed surfaces

- **WHEN** a platform shared by a fixed-size app and two following apps resizes after one following app closes
- **THEN** only the active following app adopts the resize and the fixed app retains its chosen density and size
