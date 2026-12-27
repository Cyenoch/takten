# Spec Delta

## ADDED Requirements

### Requirement: Consistent query precision at geometric boundaries

Complete and reusable query forms SHALL use the same intersection result for each eligible collider. Equal travel distances SHALL prefer initial overlap at zero, then the lower full collider identity. A terrain ray starting on a seam SHALL resolve departure and entry against the face it travels into.

#### Scenario: Equal travel across shape families

- **WHEN** a sphere sweep reaches a ball and a capsule or terrain at equal float32 travel
- **THEN** the first hit and first list entry agree on identity, travel, surface and defined witnesses, including at the query endpoint and after restore
- **AND** a strictly nearer hit wins independently of the collider identities

#### Scenario: Start on a ridge

- **WHEN** a ray leaves a grid line or triangle diagonal above the outgoing slope
- **THEN** the opposite face produces no hit or obstruction at zero distance
- **AND** a ray entering the outgoing slope reports that face's normal at zero travel
