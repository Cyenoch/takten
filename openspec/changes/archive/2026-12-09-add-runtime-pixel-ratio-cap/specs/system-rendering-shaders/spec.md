## ADDED Requirements

### Requirement: Runtime canvas pixel ratio cap

The renderer SHALL allow presentation code to set a positive, finite maximum canvas pixel ratio at runtime. It SHALL apply the cap immediately and on later explicit or platform-driven resizes. The effective ratio SHALL be at most the latest requested ratio, the runtime cap, and any applicable view budget. A cap change SHALL keep the logical canvas dimensions.

#### Scenario: Resize on a higher-density display

- **GIVEN** the renderer applies a runtime cap below the current display pixel ratio
- **WHEN** the platform reports a resize with a higher display pixel ratio
- **THEN** the logical viewport updates and the backing resolution continues to respect the runtime cap.
