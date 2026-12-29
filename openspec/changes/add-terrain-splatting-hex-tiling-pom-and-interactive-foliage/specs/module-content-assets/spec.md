## ADDED Requirements

### Requirement: Generated rigid model levels

A project SHALL be able to derive a cheaper display model from a rigid GLB at build time. Development, checks and releases SHALL use the selected target's model bytes and the declared reduction settings. A recipe MAY select a single scene. The generated model SHALL preserve the selected nodes, placement pivots, material selectors, part selections, instance order and transforms. Collision, navigation, authoring and exact inspection SHALL continue to use the original geometry.

#### Scenario: A tree and a selectable prop share a model

- **WHEN** a scene requests a reduced level for a repeated tree beside a merged prop with named triangle ranges
- **THEN** the base uses fewer submitted triangles, preserves every instance and exposes the same selectable parts and material slots
- **AND** the selected near geometry, transformed simulation surfaces and source document retain their original values

#### Scenario: A source or recipe changes

- **WHEN** a source, an effective target override or a reduction setting changes during development
- **THEN** the next successful build publishes the matching descriptor and private buffers together and rechecks the selected pair
- **AND** a failed replacement keeps the previous complete generation available

### Requirement: Coverage and error of generated levels

A generated level SHALL preserve the UV mapping, alpha cutoff, vertex alpha and geometry of masked cutouts, the complete geometry of blended surfaces and the local heights of foliage anchors. The build SHALL certify geometric deviation in both directions for the selected surfaces in model metres, including instance scale. Invalid selectors, unsupported deformation and failed certification SHALL identify the relevant asset and binding before publication.

#### Scenario: Cutouts share a batch with solid branches

- **WHEN** a subtree with folded leaf cards, solid branches, normalized colors, instanced transforms and a separate translucent slot is reduced
- **THEN** the cards retain their texture samples and holes, translucent triangles stay in source order and surviving vertices retain their original attributes
- **AND** a branch outside the declared error bound in either direction cannot be published as a valid reduction

#### Scenario: Nearby copies overlap

- **WHEN** an instanced primitive in a generated model exceeds the distance bound but a different instance covers that location
- **THEN** verification fails for the offending instance and identifies its scene binding

#### Scenario: A source cannot provide the requested level

- **WHEN** a recipe names an unavailable source, a deforming mesh or a model with no eligible reduction
- **THEN** the build reports the model and reason and leaves the original source intact
