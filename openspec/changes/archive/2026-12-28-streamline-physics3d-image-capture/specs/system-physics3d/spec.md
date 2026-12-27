# Spec Delta

## ADDED Requirements

### Requirement: Shared terrain across changing contacts

The 3D solver SHALL expose a complete, checksummed image at every committed step. Paged history SHALL retain the savings from identical terrain even when sensor contacts change the length of an image. Each capture SHALL fit the same physics capacity as the full aligned payload and remain independently restorable.

#### Scenario: A moving body repeatedly enters and leaves a sensor above fixed terrain

- **WHEN** a simulation retains 60 successive captures over a static 256 by 256, 309 by 335 or 416 by 416 cell heightfield while a body alternates between touching and leaving a sensor
- **THEN** the difference between logical bytes and peak paged storage covers at least 59 copies of the height samples
- **AND** restoring the previous tick immediately restores the sensor pair and replaying the next step reproduces its original state hash

#### Scenario: Read an incompatible image

- **WHEN** a caller supplies a checkpoint from an earlier solver image layout
- **THEN** restore rejects it before publishing any state and preserves the live contacts and pending inputs
