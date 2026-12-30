# Spec Delta

## ADDED Requirements

### Requirement: Side-by-side 2D surface inspection

The material workspace SHALL expose typed controls and reusable presets and compare the same pose, light, occluder and camera across actual quality profiles with per-pass costs and visible fallback reasons.

#### Scenario: Save an edited treatment

- **WHEN** an artist varies a dissolve edge and light mask, compares three quality tiers and reopens the asset
- **THEN** the accepted parameter bindings reproduce in Play, comparisons name each backend, pass, draw count and available timings and undo restores the prior look
