## ADDED Requirements

### Requirement: Bounded spatial route evidence

CLI and MCP SHALL expose the same revision-bound projection, path result, clearance and live agent evidence as the editor. Responses SHALL bound result size, identify continuation scope and distinguish authored map queries from the simulated step's state. Read-only requests SHALL preserve scheduler progress.

#### Scenario: Investigate an unreachable upper floor

- **WHEN** a client inspects both ends of a disconnected route and pages through the reachable portion after an edit
- **THEN** the first response distinguishes partial progress from completion and identifies both surfaces, and the next page rejects the stale revision

#### Scenario: Inspect the live queue

- **WHEN** two clients inspect a paused agent during a deferred line-of-sight test
- **THEN** both observe the same budget, last sample step and pending reason and the resumed simulation matches a run without inspection
