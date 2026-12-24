## ADDED Requirements

### Requirement: Compound collider synchronization across edits

The backend SHALL resolve each child shape from its current full identity, owning body, collider configuration and spatial ancestry on the next physics step. It MAY reuse an equivalent previously validated frame. Reuse SHALL preserve the first-step behavior after restoration and the validation of the body's current type, child scale and character collider count.

#### Scenario: Local pose changed after a commit

- **WHEN** a game writes a child transform column directly and saves a checkpoint before stepping
- **THEN** queries still see the committed pose before the step and see the edit on the next step, including after restoring that checkpoint

#### Scenario: A character's second shape becomes solid

- **WHEN** a character with a solid capsule and a child sensor changes the sensor to a solid
- **THEN** the next step rejects the ambiguous character and restoring the earlier valid checkpoint permits movement again
