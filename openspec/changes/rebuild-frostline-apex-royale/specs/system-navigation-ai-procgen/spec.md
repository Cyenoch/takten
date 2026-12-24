# Spec Delta

## ADDED Requirements

### Requirement: Bounded continuation of spatial agent routes

A spatial agent SHALL be able to follow a proven route longer than its active steering window while retaining its original destination, floor and motion owner. Continuation SHALL respect configured work and storage budgets, preserve complete directed crossings, and distinguish interim progress from final arrival, partial results, exhaustion and disconnection.

#### Scenario: Continue through a crossing

- **WHEN** an agent follows a 96-polygon route with 32 active entries and a directed crossing straddles the first window boundary
- **THEN** the agent traverses the crossing once with both endpoints, remains on valid surfaces, stays within the active limit and reports arrival only on the requested final floor

#### Scenario: Pause or replace a route

- **WHEN** a checkpoint taken during refill resumes with cold caches and a remaining link closes or the goal changes
- **THEN** work order, step hashes and progress match the equivalent uninterrupted run, and no withdrawn segment issues movement even if it previously finished searching

#### Scenario: Distinguish limits from arrival

- **WHEN** the next window is pending, a hard storage budget prevents a legal continuation or the final floor is actually disconnected in separate runs
- **THEN** pending work uses only the verified prefix, hard exhaustion names the constrained resource and stops safely, and only proven disconnection reports unreachable
- **AND** ordinary fixed-capacity route queries still report their capacity limit when asked for an oversized result
