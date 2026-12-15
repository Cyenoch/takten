## ADDED Requirements

### Requirement: Group delay and staggered parallel starts

The system SHALL let a tween group wait a delay before its first round and SHALL let a parallel group stagger its members so that member `k`, by its place when the group was created, starts `k` times the stagger after the first in the group's own time, whatever the members' speeds, rounded once to whole steps. The wait SHALL be part of the restorable simulation state and SHALL repeat when an enclosing group starts a new round.

#### Scenario: Staggered members start on evenly spaced steps

- **WHEN** a parallel group of three one-second tweens is created at 60 steps per second with a stagger of 0.1 seconds
- **THEN** the members finish on steps 60, 66 and 72 and the group finishes on step 72

#### Scenario: Stagger ignores member speed and repeats each round

- **WHEN** a parallel group with one repeat and a 0.1-second stagger holds a one-second tween at speed 1 and one at speed 2
- **THEN** the fast member finishes on steps 36 and 96 and the group on step 120

#### Scenario: A member that leaves keeps the others' starts

- **WHEN** the target of the first member of a three-member parallel group of one-second tweens with a 0.5-second stagger is destroyed on step 10 at 60 steps per second
- **THEN** the remaining members still finish on steps 90 and 120

#### Scenario: Group delay waits once before repeating rounds

- **WHEN** a sequence with a 0.5-second delay and one repeat of a 0.5-second tween runs at 60 steps per second
- **THEN** it finishes on step 90, not 120

#### Scenario: Restore during a stagger

- **WHEN** a world is restored to a snapshot taken while staggered members are still waiting
- **THEN** stepping again yields the same state hashes as the first run
