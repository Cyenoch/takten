# Spec Delta

## ADDED Requirements

### Requirement: Evidence for an agent-authored 2D room

An agent SHALL be able to create and revise a playable room through the same guarded operations as the editor, exercise it through real game input and produce revision-bound evidence for each declared objective.

#### Scenario: Build and play a platform room

- **WHEN** a request specifies three enemies, a moving platform, a double jump and reachability of every marked platform from spawn
- **THEN** the saved room and game rules meet those counts, each claimed landing has a replayable input trace and stable contact, and actual captures identify the target, camera, step and revision

#### Scenario: Repair a missed jump

- **WHEN** a measured landing falls short and the agent previews a correction while another author moves the target
- **THEN** the stale write fails, refreshed edits preserve unrelated work and the rerun includes the original miss, accepted changes, new landing and all previously passing objectives

### Requirement: Bounded verdicts for gameplay searches

Search SHALL distinguish a witnessed success, a reproducible failed attempt, incomplete exploration and proven impossibility within a declared model. A repeatable task suite SHALL record completion rate, invalid successes, work consumed and failure reasons over all attempts.

#### Scenario: Exhaust a search budget

- **WHEN** the planner runs out of steps before trying a later lift phase or receives no rendered evidence for a required checkpoint
- **THEN** the verdict is incomplete, names the missing evidence and counts the task in the denominator

#### Scenario: Compare routes from the same source

- **WHEN** CLI and MCP replay a successful run, an exhaustively checked finite impossible case and a tampered landing claim
- **THEN** both accept only witnessed successes, retain the bounded proof for the impossible case and reject the false claim at its first contradiction
