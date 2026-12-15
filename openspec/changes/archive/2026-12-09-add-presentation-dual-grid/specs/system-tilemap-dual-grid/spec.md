## ADDED Requirements

### Requirement: Presentation dual-grid layers

The system SHALL support read-only dual-grid display layers in the presentation world. Creating and destroying them SHALL leave simulation tile edits, colliders, and state hashes unchanged. Pixi SHALL render them using the owning presentation world's transforms.

#### Scenario: Decorative terrain in a rollback game

- **GIVEN** a game with simulation and presentation worlds
- **WHEN** a decorative dual-grid layer is spawned and later destroyed
- **THEN** Pixi draws the layer until it is destroyed and the simulation hash and tile edit count stay unchanged.
