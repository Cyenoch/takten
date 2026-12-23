# Spec Delta

## ADDED Requirements

### Requirement: Evenly placed effect layers

A composition SHALL support a single placement and an evenly spaced array on a circle or ellipse. Each copy SHALL have a stable angular slot, an optional radial orientation, bounded seeded angular jitter and an optional time offset by slot. Placement SHALL preserve the referenced recipe's own particle shape, launch spread, lift, tint and draw order after declared overrides.

#### Scenario: Dust around a clear center

- **WHEN** a twelve-copy layer plays a one-particle recipe on an ellipse with radii 130 and 75, zero jitter and radial launch
- **THEN** the twelve centers occupy distinct equal-angle slots on that ellipse, each launch uses its slot angle and every center stays outside the subject

#### Scenario: Change a neighboring layer

- **WHEN** the same effect plays with jitter after a neighboring layer is inserted, moved or hidden at equal available capacity
- **THEN** each original copy keeps its angle, local start and random sequence, and jitter stays inside its assigned sector

### Requirement: Bounded effect cost

Composed and ordinary bursts SHALL share the presentation particle budget and priority rules. Quality reduction SHALL preserve the angular coverage of a simultaneous ring at its admitted count. The system SHALL expose requested and admitted work, culled output and recorded submissions, distinguishing estimates of screen coverage from measured draws and triangles.

#### Scenario: Six slots available at contact

- **WHEN** twelve one-particle copies with zero jitter start together and the active tier and priority allow six more particles
- **THEN** the six admitted copies cover a full turn in equal angular increments, all prior particles survive, the report accounts for six omitted copies and the simulation particle count is unaffected

#### Scenario: A second view and a cancelled tail

- **WHEN** compatible effects share a texture and layer, a second camera sees only some copies and one effect with a trail is cancelled
- **THEN** live particles count once across cameras, per-view submissions agree with the backend, compatible draws retain their ordering and the cancelled effect contributes no further work
