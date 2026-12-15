## ADDED Requirements

### Requirement: Presentation sprite skin selection

The animation frame SHALL apply an authored skin set selected by game code or a clip key to the named sprite parts of a presentation entity.

#### Scenario: Switch a presentation sprite between looks

- **GIVEN** a presentation entity with a named sprite part and two loaded skin sets
- **WHEN** game code selects one set and a playing clip selects the other
- **THEN** the corresponding texture appears on the named part in each frame that applies a selection.

#### Scenario: Preview a keyed skin switch

- **GIVEN** a prefab with an authored skin set and a clip that selects another set
- **WHEN** the editor samples the clip after the switch
- **THEN** the selected set's texture is visible without running a simulation step.
