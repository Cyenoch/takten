## ADDED Requirements

### Requirement: Numeric surface identity

Each collider SHALL store an authored unsigned 16-bit surface tag defaulting to zero. Ray and sweep hits SHALL report the tag of the selected collider from the queried scene, including initial overlaps. Reusable outputs SHALL clear it on a miss. Committed controllers, their motion results and static motor samples SHALL report the supporting collider tag when grounded and zero in the air. Arena restoration SHALL restore these observations at the same boundary.

#### Scenario: Edit a child shape

- **WHEN** a child collider tag changes after a step
- **THEN** committed hits keep the prior tag until the next commit, while an authored preview reports the edited value

#### Scenario: Transfer and lose support

- **WHEN** a grounded controller moves onto another tagged shape, lifts off and restores a grounded snapshot
- **THEN** its ground tag follows the support, clears on departure and returns to the saved value on restore
