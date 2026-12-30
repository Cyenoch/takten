# Spec Delta

## ADDED Requirements

### Requirement: Layered character binding and weight editing

An artist SHALL be able to arrange layered character art, bind bones visually, generate a fitted mesh and initial weights, paint and smooth locked or free influences, and inspect deformation at a chosen pose before saving.

#### Scenario: Bend a painted elbow

- **WHEN** an artist binds the upper and lower arm, locks the shoulder weights and smooths the elbow under a bent pose
- **THEN** each weighted vertex has at most four normalized nonnegative influences, locked contributions remain intact and Play reproduces the saved pose

#### Scenario: Cancel a failed rebind

- **WHEN** replacement art changes the silhouette and removes a previously weighted part
- **THEN** the editor identifies affected vertices and parts, previews remapping, preserves unaffected edits and restores the previous mesh, weights and pose on cancel or undo
