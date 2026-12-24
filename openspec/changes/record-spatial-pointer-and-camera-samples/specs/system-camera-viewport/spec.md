# Spec Delta — F1 · REQ-027, REQ-031, PAIN-002

## ADDED Requirements

### Requirement: Published spatial camera impulses

A spatial camera SHALL accept local shake, kick, impact and a targeted 3D impulse with a scaled or real clock. Limits SHALL use visual angle, viewport size and corner displacement. Protection SHALL constrain the displaced eye and near plane before publication. World, seat and destination SHALL isolate motion. Disabling motion or restoring a timeline SHALL clear residual impulses.

#### Scenario: Same numeric camera in two Worlds

- **WHEN** an impulse targets one seat near a wall while a camera with the same numeric identity exists in the other World and a texture view is active
- **THEN** only the addressed view moves within its calibrated limits, its near corners remain protected and a canvas broadcast excludes the texture

#### Scenario: Hold and reduce motion

- **WHEN** scaled and real impulses run during a hold and the player enables reduced motion during recovery
- **THEN** only real time advances during the hold, all residual motion clears on that frame and re-entry or restore adds no old trauma

### Requirement: Spatial projection classification and visibility edges

Projection SHALL distinguish inside, outside, behind, near, far and invalid points using the final displayed view. Spatial notifiers SHALL report geometric frustum intersection under the layer mask per subject and view. Aggregate visibility SHALL include eligible canvas views only. Destruction SHALL emit one exit for each visible binding and restore SHALL silently rebuild the baseline.

#### Scenario: Near-plane box and split views

- **WHEN** a scaled box straddles a near plane, contains the eye, leaves two canvas frusta in turn and remains in an explicitly observed target view
- **THEN** entry and exit track actual intersections, the aggregate clears after the last canvas exit and the target keeps its own state independent of occlusion

#### Scenario: Replace an observed subject

- **WHEN** a visible subject is destroyed, its slot is reused, the camera turns and the run restores
- **THEN** listeners receive one exit for the old identity, independent edges for the new subject and no synthetic edges on restore or callbacks after unsubscribe

#### Scenario: Distinguish lateral clipping

- **WHEN** points move from inside past a side, behind the eye, across near and far limits or become nonfinite
- **THEN** only inside and outside results carry usable logical coordinates and depth, and the existing clipped projection reports visible only for inside
