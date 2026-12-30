# Spec Delta

## ADDED Requirements

### Requirement: Curve-authored ground and banks

One editable curve SHALL control the edge strip, continuous texture distance, joins, caps, fill and selected physical and navigation profiles of a 2D surface. Edits SHALL preview all affected outputs together and publish as one revision.

#### Scenario: Reshape a hill and riverbank

- **WHEN** an artist inserts a point, drags a tangent, changes a road width and closes a bank
- **THEN** the editor displays the new edges, fill, collision and walkable limits with stable texture phase at untouched anchors and undo restores all outputs

#### Scenario: Reject a broken outline

- **WHEN** the edit creates a zero-width segment, invalid crossing or failed decomposition
- **THEN** the tool locates the segment and keeps the previous playable geometry through save and reload
