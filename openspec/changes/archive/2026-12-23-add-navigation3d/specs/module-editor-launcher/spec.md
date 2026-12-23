## ADDED Requirements

### Requirement: Review spatial navigation and perception

The spatial viewport SHALL let authors isolate a floor, preview the chosen clearance profile, inspect directed links and query a path on the selected revision. In a playtest it SHALL show the committed corridor, requested and solved velocity, pending work and sight or noise evidence for an agent.

#### Scenario: Why the patrol stopped

- **WHEN** a designer selects a patrol below a bridge, inspects a blocked sight line, then rewinds across a link closure
- **THEN** the selected floor, reachable endpoint, blocking body and traversal state match the inspected step and the overlay changes neither picking nor route progress
