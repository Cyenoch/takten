# Spec Delta

## ADDED Requirements

### Requirement: Spatial document fidelity

Scene and prefab documents SHALL express local 3D transforms, cameras, drawables, surfaces, lights, environments and two-clip playback controls through the shared component schema. Asset paths, selector names, explicit overrides and part identities SHALL round-trip. Derived transforms, sampled joints, device objects and editing cameras SHALL stay outside authored data.

#### Scenario: Nested spatial prefab

- **WHEN** an author overrides the transform and clip of a nested model part, saves, reopens and reverts the override
- **THEN** the same part resolves throughout, the saved document contains only authored values and the inherited pose and clip return on revert

#### Scenario: Environment and clip dependencies

- **WHEN** an author overrides an environment image and the second clip in a blend, then renames the image and reopens the scene
- **THEN** the image reference follows the rename, both clip selectors and the weight resolve and removing a referenced selector produces a field-specific diagnostic

#### Scenario: Dimension conflict in a batch

- **WHEN** a command batch attaches a spatial child to a planar transform, gives an entity two transform kinds or supplies a zero quaternion
- **THEN** validation points to the file, entity and offending path and publishes no changes to the document, running scene or undo stack

### Requirement: Spatial spawn and refresh parity

Scene entry, prefab spawn with overrides, nested branch spawn and incremental edits SHALL initialize and refresh the same current and previous spatial poses as a clean load. A fast spawn path SHALL either satisfy the complete requested hierarchy or reject an ineligible blueprint before allocating entities.

#### Scenario: Spawn with an existing spatial parent

- **WHEN** a nested prefab is spawned below a moved parent with a root override
- **THEN** all affected parts have the correct world pose on the first read and first draw, with stable part references and scene ownership

#### Scenario: Reparent, edit and exit

- **WHEN** an author reparents a model with `keepGlobal`, changes the new parent's scale and exits the scene
- **THEN** the initial reparent preserves its world pose, the subsequent subtree matches a clean compile and exit releases scene-owned instances while persistent entities retain valid resources

### Requirement: Spatial timeline application

The entity timeline adapter SHALL resolve spatial fields by the existing scene and prefab identities, apply a complete rotation as one normalized value, and refresh affected transforms and model samples after the complete batch. Scrubbing SHALL be silent.

#### Scenario: Rotating parent and animated child

- **WHEN** a timeline rotates a parent and selects a clip time on its nested child in the same evaluation
- **THEN** advancing and scrubbing to that time show the same composed pose, the scrub fires no cue and a bad selector identifies the track and part
