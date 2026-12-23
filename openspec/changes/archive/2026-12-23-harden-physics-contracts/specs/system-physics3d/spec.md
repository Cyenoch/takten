## ADDED Requirements

### Requirement: Live motion and collision policy

The simulation SHALL discard locked components of dynamic velocity at creation and when locks take effect, publish zero motion for fixed bodies with velocity data, and wake sleeping dynamic bodies affected by a change in world gravity. Joint collision policy SHALL apply to existing solid contacts in the same step as the edit.

#### Scenario: Lock existing motion

- **WHEN** a moving box locks translation along X and rotation about Y, then unlocks both
- **THEN** the locked components stop before integration, free motion continues and unlocking restores no discarded momentum

#### Scenario: Reactivate a fixed body

- **WHEN** a moving body spends a step fixed and returns to dynamic with or without a simultaneous sleep policy edit
- **THEN** the fixed step reports zero velocity and the previous dynamic velocity stays discarded

#### Scenario: Change gravity after sleep

- **WHEN** a stationary dynamic body sleeps in zero gravity and the game enables gravity
- **THEN** an affected body falls immediately and restoring the checkpoint before the change reproduces the motion

#### Scenario: Disable contact under load

- **WHEN** a sliding joint disables contact between touching bodies and later permits it again while they overlap
- **THEN** the pair stops opposing motion and emits one end, then resumes contact with one begin, preserving unrelated pairs and the event sequence across restore
