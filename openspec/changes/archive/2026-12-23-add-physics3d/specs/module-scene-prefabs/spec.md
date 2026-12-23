# Spec Delta

## ADDED Requirements

### Requirement: Spatial physics documents

Scenes and prefabs SHALL preserve authored rigid bodies, collider shapes, named layers and geometry, joint relations, initial velocities and character settings through the shared component registry. Generated solver data, current contacts, controller results and transient movement requests SHALL stay outside authored documents.

#### Scenario: A reusable mechanical assembly

- **WHEN** a prefab with a fixed frame, hinged door, offset sensor and material override is saved, loaded, instantiated twice and refreshed
- **THEN** each hinge connects only its own parts, each override resolves to its intended child, and the two assemblies behave like equivalent entities created in code

#### Scenario: Edit and undo

- **WHEN** a designer changes the layer mask and collider dimensions of one occurrence and undoes the command
- **THEN** canonical document bytes and the next simulation from that document match the original and the other occurrence retains its own values

#### Scenario: Geometry catalog agreement

- **WHEN** authoring and game configuration declare identical named shapes in different orders
- **THEN** the editor, build and runtime agree on names, indices, dimensions and the geometry fingerprint
- **AND** changing a vertex or scale under the same name in only one entry rejects the affected target before publication with the shape and source identified

### Requirement: Valid spatial physics ownership

A collider SHALL resolve to its nearest body on itself or its spatial ancestor chain. Dynamic and kinematic bodies SHALL be spatial roots. Fixed bodies can have rigid, body-free ancestors. Physics chains SHALL use unit scale and explicit shape dimensions. Visual-only descendants can use arbitrary supported visual transforms.

#### Scenario: A scaled model on a capsule

- **WHEN** a character's model child is non-uniformly scaled while its capsule and body have unit scale
- **THEN** the change affects the displayed model only and the character's collision shape retains its authored dimensions

#### Scenario: Invalid branch

- **WHEN** a batch introduces a nested body, orphaned collider, scaled physics ancestor, cyclic reference or a joint with missing or identical endpoints
- **THEN** validation identifies the file, occurrence, component, field or relation and rejects the batch before changing any document or live assembly

### Requirement: Physical input validation

Authoring, build checks and runtime creation SHALL apply the same physical constraints to dimensions, quaternions, materials, masses, joint axes and limits, character settings and geometry references. Invalid geometry SHALL report the offending shape, sample, vertex or triangle. Heightfields and triangle surfaces SHALL belong to fixed bodies.

#### Scenario: Invalid collider variants

- **WHEN** a prefab selects an unknown convex hull, contains a zero-radius capsule or assigns a triangle surface to a dynamic body
- **THEN** each affected tool reports the offending field at its resolved source and simulation cannot begin with a substituted shape

#### Scenario: Malformed geometry

- **WHEN** a geometry definition contains a non-finite vertex, out-of-range triangle index, zero-area face, a hull with no volume or a heightfield with an incorrect sample count
- **THEN** the geometry is rejected before use with its name and the location or degeneracy that prevented construction
