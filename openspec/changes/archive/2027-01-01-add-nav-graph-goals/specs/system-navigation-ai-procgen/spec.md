# Spec Delta

## ADDED Requirements

### Requirement: Cheapest reachable graph goal

A point graph SHALL find a minimum-cost path from one start to any listed goal in one search, including both endpoints. Each directed step costs its Euclidean length times the destination's weight for this query. Weights default to one. Positive infinity closes a point to entry. The start wins if listed. Other equal-cost goals SHALL resolve to the lowest point index regardless of input order.

#### Scenario: Change the available stations

- **WHEN** a nearby station costs more to reach than a farther station, then an actor reserves the farther station and later releases it
- **THEN** successive queries on the same graph choose the farther, nearer and farther station respectively, following the current weights and edge directions

#### Scenario: Keep a fixed route for one destination

- **WHEN** the list contains a single point index, possibly repeated, and several paths have the same cost
- **THEN** the result follows the same path as a direct query to that point

#### Scenario: Resolve equal route costs

- **WHEN** the cheapest goals tie and the lower index is reachable through a zero-length edge from the other goal
- **THEN** the path reaches the lower index even if the list is reversed or contains duplicates

#### Scenario: Stay in place or report no route

- **WHEN** the start is a goal, including when closed to entry
- **THEN** the route contains only the start
- **AND** a query with no goals or no reachable goal returns `null`

#### Scenario: Diagnose invalid input

- **WHEN** the caller supplies an invalid start or goal index, or an evaluated point weight fails the minimum of one
- **THEN** the error identifies the invalid index or weighted point and the next valid query uses only its own inputs
