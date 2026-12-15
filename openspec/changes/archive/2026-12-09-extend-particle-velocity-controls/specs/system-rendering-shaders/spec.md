## ADDED Requirements

### Requirement: Particle damping modes

An effect SHALL support linear damping as the default and an opt-in exponential mode. Linear damping SHALL reduce speed by a constant amount per second at a fixed damping value. Exponential damping SHALL multiply velocity by `exp(-damping * dt)` at each movement step, using the sampled nonnegative damping coefficient in inverse seconds. The shared kernel SHALL apply the mode deterministically.

#### Scenario: Different launch speeds with proportional drag

- **GIVEN** particles with different speeds and the same positive exponential damping
- **WHEN** they move for the same time with no forces
- **THEN** each retains the same fraction of its starting speed.

#### Scenario: Constant drag at different frame rates

- **GIVEN** a particle subject to constant exponential drag alone
- **WHEN** it moves for the same elapsed time in different frame intervals
- **THEN** it SHALL travel the same distance within floating-point precision.

#### Scenario: Constant gravity and drag at different frame rates

- **GIVEN** a particle subject to constant exponential drag and constant gravity
- **WHEN** it moves for the same elapsed time in different frame intervals
- **THEN** it SHALL reach the same position and velocity within floating-point precision.

### Requirement: Per-axis burst launch scaling

A presentation burst SHALL accept separate finite nonnegative X and Y launch velocity factors, each defaulting to one. The burst SHALL apply the factors along its particle space axes, after placement rotation for world-space effects. They SHALL compose with uniform speed scaling and apply to the initial launch vector. Equal seeds and inputs SHALL reproduce the same velocities.

#### Scenario: Flatten a rotated world-space burst

- **GIVEN** a world-space effect whose burst rotates launch toward the world Y axis
- **WHEN** the burst requests a Y factor of zero
- **THEN** the launch has no world Y velocity.
