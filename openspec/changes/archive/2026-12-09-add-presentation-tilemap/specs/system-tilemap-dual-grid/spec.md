## ADDED Requirements

### Requirement: Presentation tilemap assets

The system SHALL spawn loaded and defined explicit-cell maps as read-only presentation tile layers under a common presentation root. Pixi SHALL apply the map layer offsets and draw order together with the spawn placement. Despawning the root SHALL remove all of its layers and leave simulation state and tile edits unchanged.

#### Scenario: Decorative map across the life of a scene

- **GIVEN** a tilemap asset with multiple authored layers and distinct offsets
- **WHEN** the map is spawned in the presentation world and its root is later despawned
- **THEN** Pixi draws all visible layers with their authored offsets and removes them after despawn, with the simulation hash and edit count unchanged throughout.

#### Scenario: Reloaded map asset

- **GIVEN** a presentation map already drawing a loaded asset
- **WHEN** an existing layer of that asset is replaced with updated cells or placement
- **THEN** its presentation entity draws the updated layer on the next frame.
