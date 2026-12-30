# Spec Delta

## ADDED Requirements

### Requirement: Playable 2D integration campaigns

Each published 2D reference game SHALL include a complete playable loop, failure and retry, a recorded success route, visual checkpoints, a performance workload and a first-divergence report. The public content SHALL run independently of any private production game.

#### Scenario: Survive a cooperative arena

- **WHEN** two players face a projectile wave, change equipment, move behind cover and defeat a boss through a late input and reconnect
- **THEN** both agree on hits, equipment and rewards, the occlusion and portrait samples match, and a new round drops prior effects and actors

#### Scenario: Cross a pixel platform level

- **WHEN** a player uses buffered jumping, coyote time, a slope, a one-way floor and a moving lift through a camera boundary and correction
- **THEN** the landing, attack and finish steps reproduce, pixel alignment holds and death returns to the intended checkpoint

#### Scenario: Grow and reload a settlement

- **WHEN** a player expands a map across a chunk edge, redirects at least 100 units, demolishes a crossing and saves before reopening
- **THEN** the economy, route availability, unit goals and selected UI agree with uninterrupted play and a reachable objective can be completed
