## ADDED Requirements

### Requirement: Select skinned equipment on a live actor

A model instance SHALL select its visible outfit by absolute equipment flags. Every visible part SHALL follow the actor's current pose, including blended clips and procedural joint corrections. Changing equipment SHALL preserve the actor, playback phase, layers, socket transforms and other instances' selections. All passes and spatial queries SHALL use the visible triangles at their own display sample.

#### Scenario: Equip while moving

- **WHEN** a character changes clothes mid-stride while swinging a socket-bound tool and another character wears a different outfit from the same model
- **THEN** the first character keeps its stride and grip and the second keeps its own pose and outfit
- **AND** restoring an earlier selection reproduces the same visible parts at the same animation time

#### Scenario: Switch between two camera refreshes

- **WHEN** a live camera refreshes after an outfit change while a portrait keeps its published picture
- **THEN** the live color, shadows, local outlines, picking and surface samples use only the newly selected triangles and the held picture retains its prior geometry
- **AND** a saved surface location cannot silently move to a different part after a topology change

### Requirement: Bounded outfit rendering cost

Compatible parts SHALL share vertex storage and the actor's pose. Preparing a model SHALL bound the cost of independent selections. Repeated switches among resident selections SHALL reuse index views without rebuilding geometry, loading another body or uploading extra palettes for additional cameras.

#### Scenario: Switch three independent items repeatedly

- **WHEN** an opaque single-material character toggles each combination of three items in two views
- **THEN** each view submits one skinned color draw for that character, the two views share the pose and the model owns one copy of its vertex data
- **AND** a repeated cycle through the selections has stable geometry residency and final release retires the owned buffers
