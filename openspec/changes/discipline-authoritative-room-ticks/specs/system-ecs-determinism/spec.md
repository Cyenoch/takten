# Spec Delta

## ADDED Requirements

### Requirement: Integer step quotas in a managed App frame

A managed replication App SHALL use a single step owner to execute an explicit whole-step quota per frame. Elapsed frame time SHALL neither add nor remove scheduled steps. Each successful step SHALL expose a completed boundary before the next step. Quota execution SHALL respect lifecycle changes between steps and preserve the ordinary local and synchronized session clocks.

#### Scenario: Replay the same quota under different frame times

- **WHEN** two Apps receive identical seeds, inputs and quotas of zero, one, three and two steps with different frame durations and pause requests from local presentation
- **THEN** both report frame counts of zero, one, three and two steps, produce six equal simulation projections in order and run frame consumers once per frame

#### Scenario: Stop inside the quota

- **WHEN** the first of three scheduled steps reaches a terminal match condition or a later step fails before commit
- **THEN** the terminal step is the last published boundary in the first case, and only the successful prefix is published in the failure case
- **AND** a later wake cannot consume a stale quota

#### Scenario: Keep other step owners exclusive

- **WHEN** a synchronized rollback session waits for input and an ordinary local game resumes after a long pause
- **THEN** the session follows its own input and replay timing, the local game follows its configured accumulation limit and neither executes a managed quota
