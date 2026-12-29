## ADDED Requirements

### Requirement: Declared scene-only support geometry

Projects MAY declare scene-derived geometry read by their fixed-step support queries. CLI and Editor Play SHALL include this projection in recording identity even if no separate asset file supplies it. Every asset-backed placement SHALL still resolve its declared source or fail with the missing path.

#### Scenario: Reposition a walkway

- **WHEN** the effective transform of a declared walkway changes through its parent
- **THEN** an earlier recording identifies different content and Play preserves its captured layout until restart
- **AND** restoring the original transform restores compatibility

#### Scenario: Refinish a walkway

- **WHEN** a display-only property changes and all declared support geometry and other simulation inputs stay identical
- **THEN** the recording and the current Play capture remain compatible
