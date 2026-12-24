# Spec Delta

## ADDED Requirements

### Requirement: Physical continuity across local storage modes

Every restorable tick SHALL contain the complete physical image, including sleeping and constrained bodies, pending movement, contact and sensor pairs and handle mappings. Both history modes SHALL preserve the distinction between rejection before replacement and failure after replacement.

#### Scenario: Restore a sleeping body and an active sensor

- **WHEN** a shared-history checkpoint is loaded into a fresh App and the same tick is restored over another contact history in full storage
- **THEN** immediate queries match without stepping and the next wake, constraint response, collision transitions and hashes agree with uninterrupted playback

#### Scenario: Reject before publication or fault afterwards

- **WHEN** the solver rejects a damaged candidate before publication or an observer fails after publication
- **THEN** rejection preserves the old solver, restore count, future ticks and query results, while observer failure leaves the new history selected and forces recovery before simulation continues
