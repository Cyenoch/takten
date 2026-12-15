## ADDED Requirements

### Requirement: Authored presentation burst placement

A particle effect file SHALL accept `lift`, `velocityScaleY`, and `zIndex` as optional defaults for `Particles.burst`. Supplied per-burst fields SHALL take precedence, including individual lift fields. A caller MAY attach a ground-contact callback to inherited lift.

#### Scenario: A file drives lifted particles

- **GIVEN** a loaded effect file with lift and a Y launch velocity factor
- **WHEN** the effect plays with the same seed and placement as a burst with equivalent call options
- **THEN** both bursts follow the same rendered motion, including after a bounce.

#### Scenario: Two bursts use authored draw order

- **GIVEN** two effects with different authored z-indices on the same layer
- **WHEN** the bursts overlap
- **THEN** the higher effective z-index draws on top, with any explicit per-burst value taking precedence.

#### Scenario: A burst recipe is invalid

- **WHEN** a recipe supplies a nonpositive or unordered lift speed, gravity that gives an invalid flight time, bounce outside zero to one, negative or nonfinite `velocityScaleY`, or nonfinite `zIndex`
- **THEN** reading the recipe fails with the file and field location.
