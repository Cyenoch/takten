# Spec Delta

## ADDED Requirements

### Requirement: External map fidelity by feature and location

A map import SHALL publish a source-located coverage report for visuals, collision, object data and transforms. It SHALL preserve supported semantics and prevent publication of unexplained losses or unapproved approximations.

#### Scenario: Exercise a Tiled feature matrix

- **WHEN** a map combines isometric tileset collision, parallax, nonstandard rotations, image-collection animation, color keys and template instances
- **THEN** collision and template identities survive conversion, transformed pixels and cue times match reference samples and each unrepresentable feature blocks exact delivery with a located explanation

#### Scenario: Exercise LDtk layer semantics

- **WHEN** overlapping and hidden layers have independent offsets and rule-generated tiles
- **THEN** the effective order, visibility, offset and generated tiles match exported references and a missing rule result identifies its level and layer

### Requirement: Reviewable image and skeletal reimport

Every source version SHALL expose exact, converted, unsupported and restricted features before writing. Stable source identities SHALL preserve local bindings, cues and overrides through reimport, with conflicts requiring an explicit decision.

#### Scenario: Revise a layered sprite

- **WHEN** Aseprite layers change order and an artist removes one tagged slice referenced by a local event
- **THEN** surviving tags, slice pivots, durations and bindings stay attached, the orphan is identified and cancellation preserves the last playable revision

#### Scenario: Choose an authorized interchange route

- **WHEN** a source requires an unavailable or restricted decoder or runtime
- **THEN** the report identifies the affected format and allowed export alternatives and preserves the prior assets without packaging the restricted component
