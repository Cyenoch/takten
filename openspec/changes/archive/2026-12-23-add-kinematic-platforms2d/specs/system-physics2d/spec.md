## ADDED Requirements

### Requirement: Kinematic target contact motion

A bound 2D kinematic platform SHALL accept one world pose target per eligible step, expose requested and solved motion and transfer its linear and angular motion to contacting bodies. Riders SHALL use their own friction, contact filters and character support rules. The target and carry history SHALL survive rollback on qualified backends.

#### Scenario: Crate and character travel together

- **WHEN** a level deck at rest carries a grounded character and a settled high-friction crate over 60 units in one second at 60 steps per second
- **THEN** the character travels once with its support and the crate travels within the same solver tolerance as on a velocity-driven reference deck

#### Scenario: Turn, stop and reverse

- **WHEN** a platform rotates under an off-center rider, waits, then reverses
- **THEN** the contact velocity follows the supporting point, the wait contributes zero carry, and a detached rider acquires no further motion

#### Scenario: Slippery surface and matching shapes

- **WHEN** the same reference run uses a frictionless crate, a sensor and a rider clipped by a wall
- **THEN** contacts permit slip, the sensor transports nothing and the character stops at the wall

### Requirement: Platform drive lifetime

Initial placement, an explicit teleport and a discontinuous path wrap SHALL establish a fresh pose and clear prior carry without sweeping the gap. Stopping or losing the driver SHALL clear its contribution. Binding cycles, conflicting motion owners and invalid targets SHALL report the platform and cause before any affected body moves.

#### Scenario: Moving to a different station

- **WHEN** a deck with a rider jumps to a remote station across a crate and the next target is one unit farther
- **THEN** the crate receives no impulse from the gap, the old rider stays behind and only the one-unit target contributes velocity

#### Scenario: Target loss and conflict

- **WHEN** the driver is destroyed and its slot reused, then a direct velocity controller is bound while another target owns the deck
- **THEN** the platform rests after driver loss, ignores the replacement and reports the ownership conflict before integration
