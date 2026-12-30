# Spec Delta

## ADDED Requirements

### Requirement: Layered planar outputs in a mixed scene

A composed effect SHALL preserve declared order relative to world and screen layers, share one simulation sample across views and expose exactly which planar outputs were reduced under pressure.

#### Scenario: Compare two overlapping impacts

- **WHEN** two hits overlap a moving 3D subject, planar sparks, a ribbon, a light and a distortion layer in opposing views
- **THEN** each view shows its intended occlusion and order, advancing the second view adds no particle step and budget reductions name the omitted output and cause

#### Scenario: Correct and replay an impact

- **WHEN** a late input removes one hit and the quality tier changes before the surviving effect finishes
- **THEN** the removed occurrence leaves no orphan light, trail or distortion and the surviving sample matches a clean replay at that tier
