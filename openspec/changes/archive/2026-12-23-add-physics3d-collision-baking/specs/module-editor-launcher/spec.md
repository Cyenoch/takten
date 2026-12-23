## ADDED Requirements

### Requirement: Review a collision bake in place

The spatial viewport SHALL show the proposed physical shapes over the chosen source and existing placement, distinguish preview from committed geometry and show per-part extents, shape type, part and triangle counts, byte cost and diagnostics. Review, cancellation and closing the preview SHALL preserve selection and play state.

#### Scenario: Inspect an overfilled opening

- **WHEN** an author compares a single hull across an arch with a fixed surface, hides the model and cancels
- **THEN** the filled opening and open passage are distinguishable in the overlay, the selected part and its cost can be inspected and the original placement and undo history survive

#### Scenario: A superseded preview

- **WHEN** the selected model changes while a prior calculation is in flight
- **THEN** the old result cannot draw over or be applied to the new selection and its temporary resources are released

### Requirement: Review planar collider coverage

The 2D viewport SHALL align candidate pieces with the untrimmed pivot and expose threshold, occupied area, holes, piece and vertex costs, and the affected instances before acceptance.

#### Scenario: Change the pivot and undo

- **WHEN** an author moves a pivot on a cropped mask, accepts the preview and undoes the edit
- **THEN** the overlay and physical hits move together, and undo restores the former children and their overrides as a single action
