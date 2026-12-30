# Spec Delta

## ADDED Requirements

### Requirement: Named 2D attachment frames

Sprite frames and skeletal parts SHALL expose stable named attachment frames in the displayed pose. World views and TSX portraits SHALL resolve the same outfit, frame offsets, pivot, scale, facing, visibility and local layer order.

#### Scenario: Change facing and outfit

- **WHEN** a helmet and two hand items follow a mirrored sprite through a frame pivot change and a skeletal skin switch
- **THEN** every item follows its declared point once, the portrait matches the held world pose and a missing required point names the affected item

#### Scenario: Remove and restore equipment

- **WHEN** an item is unequipped, the actor despawns, its entity slot is reused and a recording returns to the earlier pose
- **THEN** the new actor inherits no item, the old resources are released and playback restores exactly the recorded attachments
