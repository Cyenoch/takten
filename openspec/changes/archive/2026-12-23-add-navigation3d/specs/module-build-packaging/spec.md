## ADDED Requirements

### Requirement: Bake and qualify a spatial walkable surface

A build SHALL derive navigation from selected resolved fixed collision surfaces, scene placement, area and link declarations and an agent clearance profile. It SHALL bound generation work, validate links and include the resulting map and query compatibility in replay and restore identity. Only participating targets SHALL receive the data and query code.

#### Scenario: Fixed ramp and a moving deck

- **WHEN** a scene contains a transformed fixed ramp, a moving platform, a trigger and a decorative roof
- **THEN** the selected ramp contributes its world-space slope once, the other objects create no permanent walkable shortcut and a crossing to the platform needs an authored link

#### Scenario: Move a prefab between builds

- **WHEN** a designer moves a fixed occurrence or changes clearance while an earlier preview is running
- **THEN** the new map and collision snapshot agree, late output cannot replace them, incompatible history fails before restore and an unchanged rebuild yields identical map bytes

#### Scenario: Invalid map or target

- **WHEN** the link lands on an ambiguous floor, the raster exceeds capacity or a packaged map has a mismatched profile
- **THEN** the diagnostic identifies the scene, profile, endpoint or cost, the previous complete result survives and gameplay cannot start with a substitute surface

#### Scenario: Planar and server builds

- **WHEN** an existing 2D game and a navigation-enabled headless game are built from clean inputs
- **THEN** the planar build omits spatial navigation and the headless game can query the same map as the web game without a renderer or bake-time generator
