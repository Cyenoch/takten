# Spec Delta — G1 · REQ-031

## ADDED Requirements

### Requirement: Spatial follow and offscreen indicators

A spatial HUD anchor SHALL resolve a point, displayed entity or socket in the specified view. Inside points SHALL place the follow node. Outside points SHALL place the indicator in the safe viewport with its own bounds and host obstructions accounted for. Lost anchors, unavailable views, hidden subjects and behind, near, far or invalid projections SHALL hide both.

#### Scenario: Orbit an actor under a scaled panel

- **WHEN** two seats follow a rotating socket under translated and scaled parents through camera motion, zoom and UI scale changes
- **THEN** each visible origin follows its projected point within one UI pixel with no unrelated layout, and loss or slot reuse hides the old marker

#### Scenario: Aim past the host menu

- **WHEN** the target moves outside toward an obscured corner, then behind the camera and back
- **THEN** the whole indicator stays within the usable viewport clear of the host menu, reports clockwise direction from screen right and distance in metres, disappears behind the eye and yields to the returning label

### Requirement: Occurrence-aware spatial floating numbers

Floating feedback SHALL capture the world hit point at delivery, suppress duplicate occurrences per view and merge only matching full target identities and looks within the configured window. Untargeted entries SHALL stay distinct. Capacity retirement SHALL follow priority and be observable. Timeline replacement SHALL clear invalid samples.

#### Scenario: Eight targets in one step

- **WHEN** eight distinct targets are hit with capacity available, one hit repeats, a new occurrence strikes the same target and two untargeted entries arrive
- **THEN** all eight targets remain visible, only the new matching hit accumulates, the two untargeted values stay separate and moving the camera reprojects their captured points

#### Scenario: Rewind across slot reuse

- **WHEN** two seats display hits on the same actor, the pool fills, the actor is recycled and the timeline rewinds
- **THEN** each view has independent totals, retirement identifies its priority decision and the replacement and restored view inherit no stale value

#### Scenario: A second value appears while the first is rising

- **WHEN** hits with different looks arrive at the same visible point in a stationary view and one total grows during the overlap
- **THEN** placement SHALL keep their animated digits apart when a free candidate exists and preserve the captured world point through zoom and reprojection
- **AND** an optional offset SHALL move the label in layer units after projection without changing visibility of the source point

#### Scenario: Turn the camera toward another target

- **WHEN** a rising number would overlap a game-reserved screen region after reprojection
- **THEN** placement SHALL clear the region within the current view and safe area, or conceal the number until it fits again
- **AND** the number SHALL keep its original world point and lifetime

#### Scenario: Correct one hit in a total

- **WHEN** a rollback removes or replaces one of several merged once-event deliveries
- **THEN** the displayed amount SHALL include each surviving delivery once, anchored to the earliest surviving hit
- **AND** when a correction spans several displayed frames, the pool SHALL exclude unconfirmed amounts and restore reclaimed deliveries once within their original lifetime, subject to pool capacity
