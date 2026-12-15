## ADDED Requirements

### Requirement: Presentation particle recipes

The system SHALL support code-defined particle textures from runtime handles. Particle effects SHALL support an optional silhouette outline and stretch along the current velocity based on speed.

#### Scenario: Runtime-textured particles

- **GIVEN** particles with a runtime texture, an outline, and velocity stretch
- **WHEN** the renderer draws them
- **THEN** their texture and silhouette appear with the correct opacity, and faster particles stretch further along their motion.

### Requirement: Burst playback overrides

The system SHALL apply per-burst count, launch speed, angular spread and size multipliers within the effect capacity and particle budget. Burst playback SHALL use real time by default and allow explicitly selecting scaled time.

#### Scenario: Reuse a burst recipe in slow motion

- **GIVEN** two bursts of the same effect with different playback options
- **WHEN** the simulation clock stands still
- **THEN** their authored overrides stay independent, real-time particles advance, and scaled particles remain at their positions.
