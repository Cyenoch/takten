# Spec Delta

## ADDED Requirements

### Requirement: Standalone composition qualification

A new independent 3D example SHALL expose editable planar effect layers, repeatable trigger sequences and load controls. Authors SHALL compare held editor samples against shipped playback using the same content, camera, time and quality.

#### Scenario: Repeat an overload capture

- **WHEN** an author solos and restores layers, replays the two-hit sequence, forces the budget limit and recreates the device
- **THEN** captures identify selected layers and effective profiles, playback agrees at the held samples and teardown returns live effect resources to baseline
