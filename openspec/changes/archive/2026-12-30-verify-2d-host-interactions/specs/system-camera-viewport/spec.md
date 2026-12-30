# Spec Delta

## ADDED Requirements

### Requirement: Pixel-aligned picking across 2D views

Camera presentation, overlay projection and input inversion SHALL agree on the displayed viewport, scale, bars and safe-area offsets for each view including pixel snapping.

#### Scenario: Move along a room boundary

- **WHEN** a pixel camera follows a character at fractional speed through a boundary while a second view resizes at a different device scale
- **THEN** a displayed marker picks the same entity within one output pixel, bars reject world picks and a stationary target has no alternating one-pixel drift
